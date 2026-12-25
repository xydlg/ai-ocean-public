import {analysisParts, safeAnalysisText, chartSamples, roomMoney} from './insights.js';
import {accountLiveAt} from '../directory-coverage.mjs';

const byId = id => document.getElementById(id);
const minute = 60_000;
const money = value => Number.isSafeInteger(value) && value >= 0;
const sources = new Map([['analysis', 'AI 建议'], ['managed', 'AI 调控'], ['creation', 'AI 新建'], ['manual', '人工操作']]);
const phases = new Map([['observed', '只读'], ['hold', '未调控'], ['decided', '已决策，待核实'], ['verified', '已核实'],
  ['unconfirmed', '待核实'], ['failed', '未完成'], ['skipped', '未执行'], ['pending', '分析中']]);
const pendingReceipt = row => row.phase === 'decided' || row.phase === 'unconfirmed';
const eventTime = row => row.receivedAt ?? row.sentAt ?? row.decidedAt ?? row.at;
const category = row => row.kind === 'platform' ? (row.source === 'automatic' ? 'automatic' : 'manual') :
  row.kind === 'creation' ? 'managed' : row.kind;
const matches = (row, filter) => filter === 'all' || category(row) === filter || filter === 'pending' && pendingReceipt(row);
const pageSize = 30;
const platformStates = new Map([['loading', '读取中'], ['ok', '已读取'], ['partial', '记录不全'], ['denied', '无日志权限'],
  ['error', '读取失败'], ['limited', '读取受限'], ['unavailable', '暂不可用']]);

export function separateSpend(room) {
  const a = room.orderAnalysis;
  if (room.accountIds?.length < 2 || a?.source === 'crm') return true;
  if (a?.source !== 'ad' || a.scope !== 'room' || (room.adAttribution ?? a.adAttribution)?.scope !== 'account') return false;
  if (!money(a.spendFen) || a.spendFen !== room.sessionSpendFen || !Array.isArray(room.spendByAccount) ||
      room.spendByAccount.length !== room.accountIds?.length) return false;
  const missing = new Set(room.accountIds);
  let total = 0;
  for (const row of room.spendByAccount) {
    if (!money(row?.fen) || !missing.delete(row.accountId)) return false;
    total += row.fen;
  }
  return !missing.size && total === a.spendFen;
}

export function spendIntervals(room) {
  if (!separateSpend(room)) return [];
  const {observedAt, sessionSpendFen, startedAt} = room;
  const trend = chartSamples(room);
  const until = room.endedAt ?? observedAt;
  if (room.partial !== false && (room.spendComplete !== true || room.dataIssue && room.dataIssue !== 'binding') ||
      room.reportRegressed || !Array.isArray(trend) || trend.length < 2 ||
      !money(observedAt) || !money(startedAt) || !startedAt || !money(until) || until > observedAt ||
      !money(sessionSpendFen) || observedAt > 8.64e15) return [];
  const points = trend === room.trend ? trend.slice(-32) : trend;
  const intervals = [];
  for (const [index, point] of points.entries()) {
    if (!money(point?.at) || point.at < startedAt || point.at > until) return [];
    if (!index) continue;
    const start = points[index - 1];
    const elapsed = point.at - start.at;
    if (elapsed <= 0) return [];
    const complete = (start.partial === false || start.spendComplete === true) &&
      (point.partial === false || point.spendComplete === true) && elapsed >= minute && elapsed < 10 * minute &&
      money(start.sessionSpendFen) && money(point.sessionSpendFen) && point.sessionSpendFen <= sessionSpendFen &&
      point.sessionSpendFen >= start.sessionSpendFen;
    const delta = point.sessionSpendFen - start.sessionSpendFen;
    const fen = complete ? Number((BigInt(delta) * 60000n + BigInt(Math.floor(elapsed / 2))) / BigInt(elapsed)) : null;
    intervals.push({fen, from: start.at, through: point.at});
  }
  return until - points.at(-1).at < 10 * minute ? intervals : [];
}

function createSpeed({element, clock, timestamp}) {
  const plot = byId('speed-plot'), value = byId('speed-value');
  const compact = new Intl.NumberFormat('zh-CN', {notation: 'compact', maximumFractionDigits: 2});
  const label = row => clock(row.from).slice(0, 5) + ' – ' + clock(row.through).slice(0, 5) +
    (row.fen === null ? '  采样不完整' : '  ' + roomMoney(row.fen) + ' / 分钟');
  let key;
  return (room, intervals, offline) => {
    const next = JSON.stringify([room?.roomId, intervals, offline]);
    if (key === next) return;
    key = next;
    const focus = plot.contains(document.activeElement) ? document.activeElement.dataset.at : null;
    byId('desk-speed').hidden = !room;
    plot.replaceChildren();
    const prefix = offline ? '断线前 · ' : '';
    setText(value, offline ? '断线前' : '');
    if (!room) return;
    if (!intervals.some(row => row.fen !== null)) {
      const first = intervals[0]?.from;
      const message = first && !room.endedAt ? '当前关联户从 ' + clock(first).slice(0, 5) + ' 起有记录，等待连续完整采样' :
        '暂无连续的完整采样';
      plot.append(element('p', 'speed-empty', message));
      return;
    }
    const peak = Math.max(...intervals.map(row => row.fen ?? 0));
    if (!peak && intervals.every(row => row.fen === 0)) {
      setText(value, prefix + label(intervals.at(-1)));
      plot.append(element('p', 'speed-empty', '各采样时段均无新增消耗'));
      return;
    }
    const scale = element('div', 'speed-scale', element('span', '', compact.format(peak / 100)), element('span', '', '0'));
    const bars = element('div', 'speed-bars');
    bars.setAttribute('role', 'group');
    bars.setAttribute('aria-label', '各时段平均消耗，元每分钟，可按左右方向键查看');
    const buttons = intervals.map(row => {
      const bar = element('button', 'speed-slot');
      bar.type = 'button';
      bar.dataset.at = row.through;
      bar.style.flexGrow = String(row.through - row.from);
      bar.setAttribute('aria-label', label(row));
      bar.title = timestamp(row.from) + ' 至 ' + timestamp(row.through) + (row.fen === null ?
        ' 采样不完整' : ' 平均消耗 ' + roomMoney(row.fen) + ' / 分钟');
      if (row.fen === null) bar.classList.add('speed-gap');
      else {
        const height = element('span', '');
        height.style.height = (peak ? row.fen / peak * 100 : 0) + '%';
        bar.append(height);
      }
      return bar;
    });
    function inspect(index) {
      setText(value, prefix + label(intervals[index]));
      buttons.forEach((button, i) => {
        button.classList.toggle('selected', i === index);
        button.tabIndex = i === index ? 0 : -1;
      });
    }
    for (const [i, bar] of buttons.entries()) {
      bar.addEventListener('pointerenter', () => inspect(i));
      bar.addEventListener('focus', () => inspect(i));
      bar.addEventListener('keydown', event => {
        const to = {ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: buttons.length - 1}[event.key];
        if (to === undefined) return;
        event.preventDefault();
        buttons[to]?.focus({preventScroll: true});
      });
    }
    bars.addEventListener('pointerleave', () => {
      const focused = buttons.indexOf(document.activeElement);
      inspect(focused === -1 ? buttons.length - 1 : focused);
    });
    bars.addEventListener('focusout', () => inspect(buttons.length - 1));
    bars.append(...buttons);
    const ticks = element('div', 'speed-ticks', element('span', '', clock(intervals[0].from).slice(0, 5)),
      element('span', '', clock(intervals.at(-1).through).slice(0, 5)));
    plot.append(scale, bars, ticks);
    inspect(buttons.length - 1);
    if (focus) (buttons.find(node => node.dataset.at === focus) ?? buttons.at(-1)).focus({preventScroll: true});
  };
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function byAccount(records) {
  const index = new Map();
  if (Array.isArray(records)) for (const row of records) {
    if (row) index.set(row.accountId, index.has(row.accountId) ? null : row);
  }
  return index;
}

export function sharedAccounts(room, visible, active) {
  const linked = new Set(room.accountIds), shared = new Map();
  for (const other of visible) {
    if (other.roomId === room.roomId || other.status !== 'LIVING' || other.endedAt !== null ||
        !Array.isArray(other.accountIds)) continue;
    const job = active?.get(other.roomId);
    for (const id of other.accountIds) {
      if (!linked.has(id)) continue;
      const occupied = job?.source === 'managed' && job.accountIds.includes(id);
      if (occupied || !shared.has(id)) shared.set(id, occupied ? 'occupied' : 'shared');
    }
  }
  return shared;
}

const decisionLabels = new Map([['hold', '维持'], ['unchanged', '读数未变，沿用上次判断'],
  ['verified', '调控回执已核实'], ['shadow', '影子判断']]);
const decisionPhases = new Map([['checking', '核验本场数据'], ['queued', '等待模型分析'],
  ['analyzing', '正在分析'], ['waiting', '等待重新核验'], ['readOnly', '只读，暂不可调控'],
  ['observing', '观察中'], ['approval', '等待人工确认'], ['submitting', '正在提交，结果待核实'],
  ['decided', '本轮已判断'], ['timeout', '判断超时'], ['ended', '判断已结束']]);

export function decisionProgress(session, now, clock) {
  const data = session?.decisionStatus;
  if (!data || !session.accountIds?.length || !Number.isSafeInteger(now)) return null;
  const {startedAt, phase, lastDecisionAt, lastDecision, deadlineAt, observedAt, observationUntil, resumedAt} = data;
  const running = session.state === 'running';
  const since = lastDecisionAt ?? startedAt;
  if (!decisionPhases.has(phase) || !Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > now ||
      running === ['ended', 'timeout'].includes(phase) || phase === 'decided' && lastDecisionAt === null ||
      !(lastDecisionAt === null && lastDecision === null || Number.isSafeInteger(lastDecisionAt) &&
        lastDecisionAt >= startedAt && lastDecisionAt <= now && decisionLabels.has(lastDecision)) ||
      resumedAt != null && (!Number.isSafeInteger(resumedAt) || resumedAt < since || resumedAt > now) ||
      observedAt != null && (!Number.isSafeInteger(observedAt) || observedAt < (resumedAt ?? since) || observedAt > now ||
        !Number.isSafeInteger(observationUntil) || observationUntil <= observedAt || observationUntil > observedAt + 10 * minute) ||
      !Number.isSafeInteger(deadlineAt) || deadlineAt !== (observedAt ?? resumedAt ?? since) + 5 * minute) return null;
  const age = Math.floor((now - since) / 1000) + ' 秒';
  const latest = lastDecisionAt === null ? '尚无有效判断' : '上次有效判断 ' + clock(since) + '，' + decisionLabels.get(lastDecision);
  const elapsed = lastDecisionAt === null ? '已启动 ' + age + '，尚无有效判断' :
    '距上次有效判断 ' + age + '（' + decisionLabels.get(lastDecision) + '）';
  if (running && session.waiting === true) {
    if (phase !== 'waiting') return null;
    const phaseLabel = '等待数据恢复，禁止新增操作';
    return {phase, phaseLabel, expired: false, elapsed, record: phaseLabel + ' · ' + latest};
  }
  const expired = running && now >= deadlineAt;
  const observation = observedAt != null && running ? ' · 最近核验 ' + clock(observedAt) + ' · 观察截止 ' + clock(observationUntil) : '';
  const recovery = resumedAt == null ? '' : ' · 数据恢复 ' + clock(resumedAt);
  const deadline = running ? recovery + observation + ' · ' + (observedAt == null ? '判断期限 ' : '核验期限 ') + clock(deadlineAt) : '';
  const phaseLabel = expired ? '已到判断期限，等待核实托管状态' : decisionPhases.get(phase);
  const {nextAt, growth} = session;
  const scheduled = running && ['waiting', 'readOnly', 'observing', 'decided'].includes(phase) &&
    Number.isSafeInteger(nextAt) && nextAt > now && nextAt < deadlineAt &&
    (!growth || validGrowth(growth) && nextAt < growth.expiresAt);
  const next = scheduled ? ' · 下一轮检查 ' + clock(nextAt) + '（' + Math.ceil((nextAt - now) / 1000) + ' 秒后）' : '';
  return {phase, phaseLabel, expired, elapsed: elapsed + next + deadline, record: phaseLabel + ' · ' + latest + deadline};
}

function readinessMode({mode, job, session, progress, ready, now, growthReady}) {
  if (mode === 'monitor') return '普通监控 · 指标和设置分开更新，不自动调控';
  if (mode === 'analysis') return '定期分析 · 只提供建议，不自动调控';
  if (mode !== 'managed' || !job) return '本场模式待核实';
  if (job.source === 'creation') return '模板新建托管 · 仅限授权范围';
  if (!job.runId && job.expiresAt !== null && !session?.accountIds) return '单户托管 · 仅限获授权的广告对象';
  const grant = session?.growth;
  const warming = progress && !progress.expired && ['checking', 'waiting'].includes(progress.phase) &&
    session.decisionStatus.lastDecisionAt === null;
  if (grant?.autonomous === true) {
    if (!validGrowth(grant)) return '本场纯 AI 托管授权待核实';
    const label = growthLabels.get(growthSelection(grant)) + ' · ' + growthActions.get(authorizedAction(grant)) + ' · ';
    if (grant.expiresAt <= now) return label + '授权已到期';
    const phase = progress?.phaseLabel ?? '判断进度待核实';
    if (grant.mode === 'shadow') return label + phase + '，不提交调控';
    if (progress?.phase === 'approval') return label + '判断与授权不符，请核实托管记录';
    if (warming) return label + '托管预热 · ' + phase + '，暂不可放量';
    const verified = growthReady && progress && !progress.expired && progress.phase !== 'readOnly';
    return label + phase + (verified ? '，提交前仍须核验' : '，暂不可放量');
  }
  if (!progress) return '整场托管 · 判断进度待核实，请查看托管记录';
  const {phase, phaseLabel, expired} = progress;
  if (expired) return phaseLabel;
  if (session.growth?.mode === 'shadow' || session.strategy?.mode === 'shadow') {
    return '影子观察 · ' + phaseLabel + '，不提交调控';
  }
  if (['approval', 'submitting'].includes(phase)) {
    return '整场托管 · ' + phaseLabel + (ready ? '' : '，预检未通过，暂不可调控');
  }
  if (phase === 'readOnly') return '整场托管 · ' + phaseLabel;
  if (warming) return '托管预热 · ' + phaseLabel + '，暂不可调控';
  if (!ready) return '整场托管 · 预检未通过，暂不可调控';
  if (phase === 'analyzing') return '本场可判断 · 模型正在分析，提交前仍须核验';
  return '整场托管 · ' + phaseLabel;
}

const sampleLifetime = 2 * minute;
const reviewAfter = 80_000;
const needsReview = seconds => seconds == null || seconds * 1000 <= sampleLifetime - reviewAfter;

function sampleValidity(oldestAt, now, midnight) {
  if (!Number.isSafeInteger(oldestAt) || oldestAt < midnight || oldestAt > now) {
    return {oldestAt: null, remainingSeconds: null, validity: '关键读数时间待核实'};
  }
  const until = Math.min(oldestAt + sampleLifetime, midnight + dayMs);
  const remainingSeconds = Math.max(0, Math.ceil((until - now) / 1000));
  const validity = remainingSeconds === 0 ? '已过期，剩余 0 秒' :
    until - now < 1000 ? '剩余有效时间不足 1 秒' : '剩余有效时间 ' + remainingSeconds + ' 秒';
  return {oldestAt, remainingSeconds, validity};
}

export function managedReadiness({room, accounts, asOf, now, midnight, checks, mode, job, session, clock}) {
  const hold = room.reportHold ?? (mode === 'managed' && session?.state === 'running' && session.reportHold);
  const reports = byAccount(room.spendByAccount);
  const live = byAccount(room.liveByAccount);
  const validClock = [room.startedAt, room.observedAt, asOf, now, midnight].every(Number.isSafeInteger) &&
    room.startedAt > 0 && room.startedAt <= room.observedAt && room.observedAt <= asOf && asOf <= now &&
    midnight <= now && now < midnight + dayMs;
  const rows = accounts.map(({account, restriction, notice, collectionOnly, sharing, ownership}) => {
    const {accountId, name, detailAt, metricsAt, materialsAt = account.detail?.materialsAt, costAt, costFen, costQueriedAt} = account;
    const report = reports.get(accountId);
    const liveAt = room.liveByAccount === undefined ? accountLiveAt(room, accountId) : live.get(accountId)?.at;
    const noRecord = costFen === null && costAt === null && costQueriedAt != null;
    const zero = report?.fen === 0 && (noRecord || costFen === 0 && account.detail === null &&
      detailAt === null && !account.detailPartial && !account.detailOmitted);
    const occupied = sharing === 'occupied';
    const reasons = [restriction, occupied && '本机另场托管占用', notice].filter(Boolean);
    if (hold) reasons.push('本场累计消耗回退，等待复核');
    if (collectionOnly && !restriction) reasons.push('仅采集');
    if (ownership && !notice) reasons.push('归属待核实');
    const expires = [], pending = [], decisive = [];
    const mismatch = account.detail?.settingsAt !== undefined && account.detail.settingsAt !== detailAt;
    function age(label, time, latest, required) {
      const sampled = Number.isSafeInteger(time) && time > 0 && time <= now && time <= latest;
      const elapsed = sampled ? now - time : null;
      const valid = validClock && sampled && time >= room.startedAt && time >= midnight;
      if (required && !valid) reasons.push(label + (time == null ? '缺失' : time < midnight ? '已跨日' :
        sampled && time < room.startedAt ? '采于开播前' : '时间待核实'));
      else if (required && elapsed >= sampleLifetime) expires.push(label);
      else if (required && elapsed >= reviewAfter) pending.push(label);
      const reading = {label, time, seconds: sampled ? Math.floor(elapsed / 1000) : null, recent: valid && elapsed < sampleLifetime,
        warn: required && (!valid || elapsed >= reviewAfter)};
      if (required) decisive.push(valid ? reading : null);
      return reading;
    }
    const last = Math.min(room.observedAt, asOf);
    const times = [
      age('消耗', report?.at, last, true), age('效果', metricsAt, asOf, !zero), age('设置', detailAt, asOf, !zero),
      age('在播', liveAt, last, true), age(noRecord ? '日报查询' : '日报', noRecord ? costQueriedAt : costAt, asOf, true),
      age('素材', materialsAt, asOf, false),
    ];
    if (expires.length) reasons.push(expires.join('、') + '已过期');
    if (!money(report?.fen) || !zero && !money(costFen)) reasons.push('消耗待核实');
    if (zero && noRecord && times[2].recent) decisive.push(times[2]);
    if (mismatch || !zero && metricsAt != null && detailAt != null && metricsAt < detailAt) {
      times[2].recent = false;
      times[2].warn = true;
      decisive.push(null);
      reasons.push('设置与效果时间不符');
    }
    const oldest = decisive.every(Boolean) ? decisive.reduce((a, b) => a.time <= b.time ? a : b) : null;
    if (!zero && !notice && materialsAt !== undefined && (times[5].seconds === null || materialsAt < midnight ||
        materialsAt > metricsAt || account.detail?.materialsAt !== undefined && account.detail.materialsAt !== materialsAt ||
        now - materialsAt >= 5 * minute)) {
      times[5].warn = true;
      reasons.push(materialsAt === null ? '素材缺失' : now - materialsAt >= 5 * minute ? '素材已过期' : '素材时间待核实');
    }
    if (!notice && (account.detailPartial || account.detail?.partial || account.detail?.truncated ||
        account.detailIssues?.length || account.detail?.issues?.length || account.analysisCore)) reasons.push('明细不完整');
    if (!zero && !account.detail && !account.detailOmitted && detailAt) reasons.push('明细未取得');
    if (!reasons.length && !zero && account.stale !== false) reasons.push('采集状态待核实');
    const observe = !reasons.length && zero;
    if (observe) reasons.push('本场零消耗，仅观察');
    if (!reasons.length && pending.length) reasons.push(pending.join('、') + '需重核');
    if (!reasons.length && midnight + dayMs - now <= sampleLifetime - reviewAfter) reasons.push('即将跨日，需重核');
    const status = collectionOnly ? 'collect' : restriction ? 'restricted' : observe ? 'observe' : reasons.length ? 'review' : 'ready';
    const detail = account.detailPartial || account.detail?.partial || account.detail?.truncated ? 'partial' :
      account.detailOmitted ? 'summary' : account.detail ? 'full' : 'missing';
    return {accountId, name, times, status, sharing, ownership, detail, budgetReady: account.budgetCoverage === 'confirmed',
      ...sampleValidity(oldest?.time, now, midnight), oldestLabel: oldest?.label ?? '',
      expiredSettings: expires.includes('设置'),
      reason: reasons.join(' · ') || '数据就绪'};
  });
  const total = room.accountIds.length;
  const count = status => rows.filter(row => row.status === status).length;
  const expired = rows.filter(row => row.expiredSettings).length;
  const owners = rows.filter(row => row.ownership).length;
  const shared = rows.filter(row => row.sharing).length;
  const occupied = rows.filter(row => row.sharing === 'occupied').length;
  const restricted = count('restricted'), collect = count('collect'), observe = count('observe');
  const review = rows.filter(row => row.status === 'review' && !row.expiredSettings && !row.ownership &&
    row.sharing !== 'occupied').length;
  const linked = new Set(room.accountIds);
  const complete = total > 0 && rows.length === total && rows.every(row => linked.delete(row.accountId));
  const roomTimes = [room.observedAt, room.orderAnalysis?.through];
  const timed = validClock && roomTimes.every(time => Number.isSafeInteger(time) && time >= room.startedAt && time <= asOf);
  const oldest = complete && timed && rows.every(row => row.oldestAt !== null) ?
    Math.min(...roomTimes, ...rows.map(row => row.oldestAt)) : null;
  const validity = sampleValidity(oldest, now, midnight);
  const roomReview = timed && now - Math.min(...roomTimes) >= reviewAfter && rows.every(row => row.status === 'ready');
  const blockers = [!complete && '关联户不全', expired && expired + ' 户设置已过期',
    roomReview && '整场读数需重核',
    owners && owners + ' 户归属待核实', occupied && occupied + ' 户被本机另场托管占用',
    review && review + ' 户需重核', collect && collect + ' 户仅采集', restricted && restricted + ' 户无托管权限',
    observe && observe + ' 户仅观察', ...checks].filter(Boolean);
  const ready = count('ready');
  const waiting = mode === 'managed' && (job?.waiting === true || session?.state === 'running' && session.waiting === true);
  const progress = mode === 'managed' && session?.state === 'running' && (!waiting || session.waiting === true) ?
    decisionProgress(session, now, clock) : null;
  const detailed = rows.filter(row => row.detail === 'full' || row.detail === 'summary').length;
  const omitted = rows.filter(row => row.detail === 'summary').length;
  const budgets = rows.filter(row => row.budgetReady).length;
  const current = !needsReview(validity.remainingSeconds);
  const growthReady = mode !== 'waiting' && !waiting && current && ready === total && detailed === total && budgets === total && !blockers.length;
  let state = mode === 'waiting' ? '原托管授权待核实，禁止新增操作' :
    waiting && session?.growth?.mode === 'shadow' ? '仅模拟，等待重新核验本场数据，不提交调控' :
    waiting ? '托管等待数据恢复，禁止新增操作' :
    mode === 'analysis' && job?.waiting === true ? '定期分析等待数据恢复' : '';
  if (!state && hold && mode === 'managed' && (job?.runId || job?.expiresAt === null) && job.source !== 'creation') {
    state = now >= hold.until || progress?.expired ? '已到等待期限，请核实托管状态' : '整场托管 · 累计消耗回退，暂缓调控';
  }
  state ||= readinessMode({mode, job, session, progress, now, growthReady,
    ready: current && ready > 0 && ready + observe === total && !checks.some(Boolean)});
  const note = waiting ? '数据恢复后将重新核验本场状态。原授权到期时间不变。' :
    progress && session.decisionStatus.observedAt != null ?
    '计划观察期间继续核验数据。连续 5 分钟没有有效核验将停止本场托管。观察不会延长放量授权。' :
    progress ? '连续 5 分钟没有有效判断将停止本场托管。复核后沿用上次判断也计入有效判断。' :
    mode === 'monitor' ? '普通监控可复用广告设置。更新效果指标不会延长设置的调控有效期。' : '';
  const recent = index => rows.filter(row => row.times[index].recent).length + '/' + total + ' 户';
  const samples = '采样未满 120 秒 · 效果指标 ' + recent(1) + ' · 广告设置 ' + recent(2);
  const sharing = shared ? shared + ' 户跨场共用，同一广告户一次只能托管一场' : '';
  const details = '明细已采集 ' + detailed + '/' + total + ' 户' + (omitted ? '（其中 ' + omitted + ' 户仅显示摘要）' : '') +
    ' · 在投预算已核实 ' + budgets + '/' + total + ' 户';
  const growthCheck = [details, samples, '仅观察 ' + observe + ' 户 · 跨场共用 ' + shared + ' 户',
    growthReady ? '每轮仍须核实成本、转化和剩余额度。' : '预检尚未通过，当前不能放量。'].join('。');
  return {rows, total, ready, state, samples, sharing, note, progress, growthCheck, ...validity, summary: blockers.join(' · ')};
}

function createReadiness({element, timestamp}) {
  const panel = byId('desk-readiness'), summary = byId('readiness-summary');
  const list = byId('readiness-list'), activity = byId('readiness-activity');
  const state = element('span', 'readiness-state'), samples = element('span', 'readiness-samples');
  const progress = element('span', 'readiness-progress'), sharing = element('span', 'readiness-sharing');
  const validity = element('span', 'readiness-validity');
  summary.before(state, progress, samples, validity, sharing);
  const note = element('p', 'muted');
  const growthCheck = element('p', 'form-message', '本场预检数据待核实，当前不能放量。');
  list.before(note);
  let scope, current, entries = [];
  function draw() {
    if (!current || !panel.open) return;
    const {rows} = current;
    if (rows.length !== entries.length || rows.some((row, i) => entries[i].accountId !== row.accountId)) {
      entries = rows.map(({accountId, times}) => {
        const name = element('strong', ''), reason = element('div', 'readiness-reason'), shared = element('span', '');
        const ages = times.map(({label}) => element(['设置', '效果'].includes(label) ? 'strong' : 'span', ''));
        const [spend, metrics, settings, ...other] = ages;
        const remaining = element('div', 'readiness-validity');
        const item = element('li', '', element('div', 'readiness-head', name, shared, element('span', '', accountId)),
          reason, element('div', 'readiness-times', settings, metrics, spend, ...other), remaining);
        return {accountId, name, reason, shared, ages, remaining, item};
      });
      list.replaceChildren(...entries.map(entry => entry.item));
    }
    rows.forEach((row, i) => {
      const {name, reason, shared, ages, remaining} = entries[i];
      setText(name, row.name || '广告户');
      setText(shared, row.sharing ? '跨场共用' : '');
      shared.hidden = !row.sharing;
      setText(reason, row.reason);
      reason.dataset.warn = String(row.status !== 'ready');
      setText(remaining, (row.oldestLabel ? '最早采样为' + row.oldestLabel + ' · ' : '') + row.validity);
      remaining.dataset.warn = String(needsReview(row.remainingSeconds));
      row.times.forEach(({label, time, seconds, warn}, j) => {
        setText(ages[j], label + ' ' + (seconds === null ? '—' : seconds + ' 秒'));
        ages[j].dataset.warn = String(warn);
        ages[j].title = seconds === null ? '采样时间待核实' : timestamp(time);
      });
    });
  }
  panel.addEventListener('toggle', draw);
  function update(key, data) {
    if (scope !== key) {
      scope = key;
      panel.open = false;
      activity.hidden = true;
      activity.textContent = '';
      entries = [];
      list.replaceChildren();
    }
    panel.hidden = !data;
    current = data;
    setText(byId('readiness-count'), data ? '调控数据就绪 ' + data.ready + '/' + data.total + ' 户' : '');
    setText(state, data?.state ?? '');
    setText(progress, data?.progress?.elapsed ?? '');
    progress.dataset.warn = String(!!data?.progress?.expired);
    setText(samples, data?.samples ?? '');
    setText(validity, data ? '整场最早读数 · ' + data.validity : '');
    validity.dataset.warn = String(needsReview(data?.remainingSeconds));
    setText(growthCheck, data?.growthCheck ?? '本场预检数据待核实，当前不能放量。');
    setText(sharing, data?.sharing ?? '');
    setText(note, data?.note ?? '');
    note.hidden = !data?.note;
    setText(summary, data ? data.summary || '执行前仍须核实授权、目标和风控' : '');
    summary.dataset.warn = String(!!data?.summary);
    draw();
  }
  return {update, growthCheck};
}

function setupLayout() {
  const board = byId('desk-board');
  const data = board.querySelector('.desk-data');
  const tools = document.querySelector('.desk-tools-heading');
  const links = document.querySelector('.desk-links');
  const topbar = document.querySelector('.topbar');
  const expand = byId('desk-fullscreen');
  const stacked = window.matchMedia('(max-width: 730px)');
  let expanded = false;

  function measure() {
    if (stacked.matches || !board.classList.contains('has-room') || !board.getClientRects().length) return;
    const offset = Math.ceil(board.getBoundingClientRect().top + window.scrollY);
    board.style.setProperty('--desk-offset', offset + 'px');
  }
  const resize = new ResizeObserver(measure);
  for (const node of [topbar, document.querySelector('.desk-heading'), byId('workspace-alerts'), byId('operation-status'),
    byId('connection-notice'), byId('room-mode-message')]) resize.observe(node);
  function jump(node, title) {
    const inset = getComputedStyle(topbar).position === 'sticky' ? topbar.offsetHeight : 0;
    window.scrollBy(0, node.getBoundingClientRect().top - inset - 12);
    byId(title).focus({preventScroll: true});
  }
  byId('desk-jump-detail').addEventListener('click', () => jump(tools, 'detail-title'));
  byId('desk-jump-activity').addEventListener('click', () => jump(byId('desk-activity'), 'activity-title'));
  byId('desk-return').addEventListener('click', () => {
    window.scrollTo(0, 0);
    byId('desk-title').focus({preventScroll: true});
  });

  expand.hidden = !document.fullscreenEnabled;
  document.addEventListener('fullscreenchange', () => {
    expanded = document.fullscreenElement === document.documentElement;
    expand.setAttribute('aria-pressed', String(expanded));
    setText(expand.querySelector('span'), expanded ? '退出全屏' : '全屏');
    measure();
  });
  expand.addEventListener('click', async () => {
    try {
      if (expanded) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      expand.title = '浏览器未允许全屏，请使用浏览器的全屏功能';
    }
  });

  return (active, changed) => {
    links.hidden = tools.hidden = !active;
    board.classList.toggle('has-room', active);
    if (!active && expanded) void document.exitFullscreen().catch(() => {});
    if (changed) data.scrollTop = 0;
    if (active && changed) measure();
  };
}

function eventTitle(row, editions) {
  const edition = editions.get(row.edition) ?? '投放对象';
  switch (row.action) {
    case 'observe': return row.phase === 'failed' ? '本轮分析未完成' : '';
    case 'hold': return row.phase === 'failed' ? '本轮判断未完成' : row.phase === 'skipped' ? '已跳过本轮' : '维持当前投放';
    case 'enable': return '开启' + edition;
    case 'pause': return '暂停' + edition;
    case 'budget':
    case 'bid': {
      const delta = [row.previous, row.next].every(money) ? `  ${roomMoney(row.previous)} → ${roomMoney(row.next)}` : '';
      return '修改' + edition + (row.action === 'budget' ? '预算' : '出价') + delta;
    }
    case 'adjust': {
      const delta = [row.previous, row.next].every(Number.isFinite) ? '  ' + row.previous + '% → ' + row.next + '%' : '';
      return '调整定向溢价' + delta;
    }
    case 'create': return '新建' + edition + (row.phase === 'verified' ? ' · 已关闭' : '');
    default: return '投放操作';
  }
}

function showManagedActivity(rows, clock, editions) {
  const activity = byId('readiness-activity');
  const managed = rows.filter(row => row.kind === 'managed');
  const decisionAt = row => row.decidedAt ?? row.at;
  const decision = managed.reduce((latest, row) =>
    !latest || decisionAt(row) > decisionAt(latest) ? row : latest, null);
  const receipt = managed.find(row => row.requestId && row.action !== 'hold' &&
    ['verified', 'unconfirmed', 'failed'].includes(row.phase));
  const lines = [];
  if (decision) {
    const proposed = decision.action !== 'hold' && decision.phase !== 'verified' ? '拟' : '';
    lines.push([decision.decidedAt ? '最近决策' : '最近调控', clock(decisionAt(decision)), proposed + eventTitle(decision, editions),
      decision.name, decision !== receipt && phases.get(decision.phase)].filter(Boolean).join(' '));
  }
  if (receipt) lines.push([receipt.receivedAt ? '最近回执' : '最近请求',
    receipt.receivedAt || receipt.sentAt ? clock(receipt.receivedAt ?? receipt.sentAt) : '', receipt !== decision && receipt.name,
    phases.get(receipt.phase)].filter(Boolean).join(' '));
  setText(activity, lines.join(' · '));
  activity.hidden = !lines.length;
}

function platformActivity(platform, room, names, timestamp) {
  const {roomId, startedAt, endedAt} = room;
  if (!platform) return {summary: '当前中心未提供巨量后台记录', details: '请确认中心是否已接入巨量操作日志。', rows: []};
  if (platform.roomId !== roomId || platform.startedAt !== startedAt || !timestamp(startedAt) ||
      !Array.isArray(platform.accounts) || !Array.isArray(platform.records)) {
    return {summary: '巨量后台记录待核实', details: '未能核对本场日志，已隐藏相关记录。', rows: []};
  }
  const accounts = new Map(platform.accounts.map(row => [row?.accountId, row]));
  const cutoffs = new Map(), states = new Map(), details = [];
  let earliest = Infinity, complete = 0;
  for (const [id, name] of names) {
    const account = accounts.get(id);
    const status = platformStates.has(account?.status) ? account.status : 'unavailable';
    const through = account?.through;
    const cutoff = !['loading', 'denied', 'unavailable'].includes(status) && through >= startedAt && timestamp(through);
    if (cutoff) cutoffs.set(id, through);
    const state = status === 'ok' && !cutoff ? 'unavailable' : status;
    if (state === 'ok') {
      earliest = Math.min(earliest, through);
      complete++;
    } else states.set(state, (states.get(state) ?? 0) + 1);
    const label = platformStates.get(state);
    details.push([name, id, label, cutoff && '截至 ' + cutoff].filter(Boolean).join(' · '));
  }
  const rows = [], seen = new Set();
  for (const row of platform.records) {
    if (!cutoffs.has(row?.accountId) || typeof row.id !== 'string' || !row.id || !Number.isSafeInteger(row.at) ||
        row.at < startedAt || row.at > cutoffs.get(row.accountId) || endedAt != null && row.at >= endedAt ||
        !['room', 'account'].includes(row.scope) || !['operator', 'unknown', 'automatic'].includes(row.source) ||
        ![row.operator, row.title, row.objectName, row.objectType].every(value => typeof value === 'string') ||
        row.objectId !== null && typeof row.objectId !== 'string' || !Array.isArray(row.changes) ||
        !row.changes.every(value => typeof value === 'string')) continue;
    const id = 'platform-' + row.accountId + '-' + row.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const {accountId, at, operator, title, objectName, objectId, objectType, changes, scope, source} = row;
    rows.push({id, kind: 'platform', name: names.get(accountId), accountId, at, operator, title,
      objectName, objectId, objectType, changes, scope, source});
  }
  const coverage = Array.from(states, ([state, count]) => count + ' 户' + platformStates.get(state));
  if (complete) coverage.unshift(complete + ' 户已读至 ' + timestamp(earliest).slice(5));
  const empty = states.has('loading') ? '正在读取巨量后台记录…' :
    states.size ? '巨量后台记录不完整，请展开上方摘要查看各户状态。' : '';
  if (!empty && !rows.length && complete) coverage.push('暂未返回本场时段记录');
  return {summary: ['巨量后台', ...coverage].join(' · '), details: details.join('\n'), rows, empty};
}

function createFeed({element, clock, timestamp, editions, openHistory}) {
  const body = byId('activity-body'), list = byId('activity-list');
  const filters = [...document.querySelectorAll('[data-feed]')];
  const pending = byId('activity-pending'), empty = byId('activity-empty');
  const notice = byId('activity-notice');
  const coverage = byId('activity-platform'), more = byId('activity-more');
  let filter = 'all', records = [], signature, message = '', platformMessage, example = false, limit = pageSize, day;

  function entry(row) {
    const item = element('li', 'activity-item');
    item.dataset.kind = category(row);
    if (row.phase) item.dataset.phase = row.phase;
    item.dataset.entry = row.id;
    const details = element('details', '');
    const time = element('time', '', clock(eventTime(row)));
    time.title = timestamp(eventTime(row));
    if (time.title.slice(0, 10) !== day) time.prepend(time.title.slice(5, 10) + ' ');
    const platform = row.kind === 'platform';
    const origin = {automatic: '系统 / API', unknown: '来源待核', operator: row.scope === 'room' ? '本场操作' : '关联户同期'};
    const status = element('span', 'activity-phase', platform ? origin[row.source] : row.periodic ? '定期分析' : phases.get(row.phase));
    const source = platform ? '巨量后台' : row.kind === 'manual' ? '本机回执' :
      row.action === 'hold' && row.kind === 'managed' ? 'AI 托管' : sources.get(row.kind);
    const meta = element('span', 'activity-meta', element('b', '', source), status, time);
    const summary = element('summary', '', meta);
    const info = element('dl', 'activity-info');
    function field(label, value) {
      if (value) info.append(element('dt', '', label), element('dd', '', value));
    }
    details.append(summary, info);
    item.append(details);
    if (platform) {
      item.dataset.source = row.source;
      const object = [row.objectType, row.objectName || row.objectId].filter(Boolean).join(' · ');
      const operator = row.source === 'automatic' ? row.operator : '操作人 ' + (row.operator || '未提供');
      summary.append(element('strong', 'activity-action', [operator, row.title || '操作内容未提供'].filter(Boolean).join(' · ')));
      if (row.changes.length) {
        const change = element('span', 'activity-reason', row.changes[0]);
        if (row.changes.length > 1) change.append(element('span', 'activity-changes', '\n' + row.changes.slice(1).join('\n')));
        summary.append(change);
      }
      summary.append(element('span', 'activity-account', object || '对象未提供'));
      summary.append(element('span', 'activity-account', '广告户 · ' + (row.name || row.accountId)));
      if (row.scope === 'account') summary.append(element('span', 'activity-scope', '关联户同期操作 · 本场归属待核'));
      field('操作人', row.operator || '未提供');
      field('广告户号', row.accountId);
      field('对象 ID', row.objectId);
      field('操作时间', time.title);
      return item;
    }
    const attempted = row.phase !== 'verified' && ['enable', 'pause', 'create', 'adjust', 'budget', 'bid'].includes(row.action);
    const title = (attempted ? '拟' : '') + eventTitle(row, editions);
    if (title) summary.append(element('strong', 'activity-action', title));
    const account = row.name || row.accountId;
    if (account) summary.append(element('span', 'activity-account', account));
    const reason = row.kind === 'analysis' && row.reason ? safeAnalysisText(row.reason.trim()) : row.reason?.trim();
    if (reason && (row.kind !== 'manual' || row.phase !== 'verified')) {
      const brief = row.kind === 'analysis' ? analysisParts(reason).judgment : reason;
      const description = element('span', 'activity-reason', brief);
      if (brief !== reason) details.addEventListener('toggle', () => setText(description, details.open ? reason : brief));
      summary.append(description);
    }
    field('广告户号', row.accountId);
    field('对象 ID', row.targetId);
    field('请求号', row.requestId);
    field('发起时间', timestamp(row.at));
    if (row.sentAt) field('提交时间', timestamp(row.sentAt));
    if (row.receivedAt) field('核实时间', timestamp(row.receivedAt));
    if (row.recordedAt !== eventTime(row)) field('记录时间', timestamp(row.recordedAt));
    if (row.kind === 'manual' && row.phase === 'verified') field('核实结果', reason);
    if (pendingReceipt(row)) {
      const creation = row.kind === 'creation' || row.action === 'create';
      const route = creation ? '「新建记录」' : '「投放明细」中的「调控历史」';
      const tip = example ? '这是演示记录。正式投放时应按原请求核实，避免重复提交。' :
        '请到' + route + '按原请求核实，避免重复提交。';
      const hint = element('p', 'activity-tip', tip);
      if (!example && !creation && row.accountId) {
        const link = element('button', 'text-button', '查看本户调控历史');
        link.type = 'button';
        link.addEventListener('click', event => {
          if (event.isTrusted && item.isConnected) openHistory(row.accountId);
        });
        hint.append(link);
      }
      details.append(hint);
    }
    return item;
  }

  function showMore(total) {
    more.hidden = total <= limit;
    setText(more, more.hidden ? '' : '查看更多（已显示 ' + limit + ' / ' + total + ' 条）');
  }

  function draw(reset) {
    if (reset) limit = pageSize;
    const visible = records.filter(row => matches(row, filter));
    coverage.hidden = !['manual', 'all'].includes(filter) || !coverage.querySelector('summary').textContent;
    byId('activity-attribution').hidden = filter !== 'manual';
    if (reset) coverage.querySelector('details').open = false;
    for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.feed === filter));
    pending.setAttribute('aria-pressed', String(filter === 'pending'));
    const current = [...list.children];
    const opened = new Set(current.filter(item => item.firstChild.open).map(item => item.dataset.entry));
    const focus = list.contains(document.activeElement) ? document.activeElement.closest('li')?.dataset.entry : null;
    const link = focus && document.activeElement.matches('button');
    const focusedMore = document.activeElement === more;
    if (!reset && focus && visible.slice(limit, limit + pageSize).some(row => row.id === focus)) limit += pageSize;
    const top = body.getBoundingClientRect().top;
    const anchor = !reset && body.scrollTop > 0 && current.find(item => item.getBoundingClientRect().bottom > top);
    const y = anchor && anchor.getBoundingClientRect().top;
    const children = visible.slice(0, limit).map(row => {
      const item = entry(row);
      item.firstChild.open = !reset && opened.has(row.id);
      return item;
    });
    list.replaceChildren(...children);
    showMore(visible.length);
    empty.hidden = !!children.length;
    const noRecords = filter === 'all' ? '本场暂无可展示的动态' : '本场暂无可展示的' + sources.get(filter) + '记录';
    setText(empty, children.length ? '' : message || !coverage.hidden && platformMessage || noRecords);
    if (reset) body.scrollTop = 0;
    const target = anchor && children.find(item => item.dataset.entry === anchor.dataset.entry);
    if (target) body.scrollTop += target.getBoundingClientRect().top - y;
    if (focusedMore && more.hidden) body.focus({preventScroll: true});
    else if (focus && !reset) {
      const retained = children.find(item => item.dataset.entry === focus);
      const next = link && retained?.querySelector('button') || retained?.querySelector('summary');
      (next ?? filters.find(button => button.dataset.feed === filter) ?? pending).focus({preventScroll: true});
    }
  }

  for (const button of filters) button.addEventListener('click', () => {
    filter = button.dataset.feed;
    draw(true);
  });
  pending.addEventListener('click', () => {
    filter = filter === 'pending' ? 'all' : 'pending';
    draw(true);
  });
  more.addEventListener('click', () => {
    const visible = records.filter(row => matches(row, filter));
    const items = visible.slice(limit, limit + pageSize).map(entry);
    list.append(...items);
    limit += pageSize;
    showMore(visible.length);
    items[0]?.querySelector('summary').focus({preventScroll: true});
  });

  return (rows, status, note, demo, changed, platform, observedDay) => {
    setText(coverage.querySelector('summary'), platform?.summary ?? '');
    setText(coverage.querySelector('details p'), platform?.details ?? '');
    const key = JSON.stringify([rows, status, note, demo, !!platform, platform?.empty, observedDay]);
    if (!changed && signature === key) return;
    signature = key;
    records = rows;
    day = observedDay;
    message = status;
    platformMessage = platform?.empty;
    example = demo;
    const count = records.filter(pendingReceipt).length;
    if (!count && document.activeElement === pending) filters[0].focus({preventScroll: true});
    pending.hidden = !count;
    setText(pending, count ? count + ' 条待核实' : '');
    setText(byId('activity-source'), demo ? '示例 · 北京时间' : '北京时间');
    setText(notice, note);
    notice.hidden = !note;
    if (changed || !count && filter === 'pending') filter = 'all';
    draw(changed);
  };
}

const growthModes = new Map([
  ['', '关闭'], ['shadow', '影子观察'], ['manual', '人工确认'], ['first', '首次放量'], ['continuous', '连续放量'],
]);
const autonomousModes = new Map([['autonomous', 'continuous'], ['autonomousShadow', 'shadow']]);
const growthLabels = new Map([...growthModes, ['autonomousShadow', '本场纯 AI 托管 · 仅模拟'], ['autonomous', '本场纯 AI 托管 · 实际调控']]);
const growthSelection = grant => grant.autonomous === true ? (grant.mode === 'shadow' ? 'autonomousShadow' : 'autonomous') : grant.mode;
const dayMs = 24 * 60 * minute;
const nextMidnight = at => at + dayMs - (at + 8 * 60 * minute) % dayMs;
const maximumMinutes = autonomous => autonomous ? 720 : 120;
const latestExpiry = (grant, now) => grant.autonomous ?
  Math.min(now + maximumMinutes(true) * minute, grant.plannedEndAt, nextMidnight(now)) : now + maximumMinutes(false) * minute;
const growthSummary = selection => '本场增长授权 · ' + (selection ? growthLabels.get(selection) : '关闭（可选纯 AI 托管或模拟）');
const growthActions = new Map([['', '请选择增长动作'], ['budget', '只加日预算'], ['bid', '只提价，不加预算'], ['both', '加日预算和提价']]);
const authorizedAction = grant => grant.allowBudget === false ? 'bid' : grant.allowBid ? 'both' : 'budget';
const configuration = '请管理员在「主播配置」的「投放设置」中核对调整后上限、单次上调幅度和金额、单场及单户累计上调金额，确保五项均已生效。';
const growthLimits = [
  ['maxRoomSpendFen', '本场总消耗上限'], ['maxAccountRiskFen', '单户风险上限'],
  ['maxIncreaseFen', '单次上调上限'], ['maxRoomIncreaseFen', '本场累计上调上限'], ['maxAccountIncreaseFen', '单户累计上调上限'],
];
const growthExtras = [['allowBid', '提高出价', 'bidFen'], ['allowRate', '上调溢价', 'rate']];
const growthKeys = new Set(['mode', 'policyVersion', 'settingsVersion', 'expiresAt', 'plannedEndAt', 'trial', 'allowEnable', 'autonomous', 'allowBudget',
  ...growthLimits.map(([key]) => key), ...growthExtras.map(([key]) => key)]);
const positive = value => money(value) && value > 0;
const growthAmount = value => positive(value) && value / 100 < 2 ** 46;
const growthSpend = room => room?.orderAnalysis?.source === 'ad' && room.orderAnalysis.scope === 'room' ? room.orderAnalysis.spendFen : null;
const validVersion = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const advanced = mode => mode === 'manual' || mode === 'continuous';

function validGrowth(grant) {
  if (grant && Object.hasOwn(grant, 'allowBudget') &&
      (grant.autonomous !== true || grant.allowBudget !== false || grant.allowBid !== true)) return false;
  if (grant && Object.hasOwn(grant, 'autonomous') && (grant.autonomous !== true || !['continuous', 'shadow'].includes(grant.mode) ||
      grant.allowRate !== false || !Object.hasOwn(grant, 'plannedEndAt') || grant.expiresAt > grant.plannedEndAt)) return false;
  return !!grant?.mode && growthModes.has(grant.mode) && Object.keys(grant).every(key => growthKeys.has(key)) &&
    validVersion(grant.policyVersion) && validVersion(grant.settingsVersion) &&
    positive(grant.expiresAt) && grant.expiresAt <= 8.64e15 &&
    (!Object.hasOwn(grant, 'plannedEndAt') || positive(grant.plannedEndAt) && grant.plannedEndAt <= 8.64e15) &&
    (!Object.hasOwn(grant, 'trial') || grant.mode === 'first' && ['aa', 'ab'].includes(grant.trial)) &&
    grant.allowEnable === false && growthLimits.every(([key]) => growthAmount(grant[key])) && grant.maxIncreaseFen <= grant.maxRoomIncreaseFen &&
    grant.maxIncreaseFen <= grant.maxAccountIncreaseFen &&
    growthExtras.every(([key]) => grant[key] === false || (advanced(grant.mode) || grant.autonomous === true) && grant[key] === true);
}

function validTrial(grant, trial) {
  if (!grant?.trial) return trial === undefined;
  return trial?.phase === grant.trial && ['control', 'assisted'].includes(trial.group) &&
    trial.allowIncrease === (grant.trial === 'ab' && trial.group === 'assisted');
}

function growthMatches(request, session) {
  const expected = request.growth, actual = session.growth;
  if (!validTrial(expected, session.growthTrial)) return false;
  if (!expected) return expected === undefined && actual === undefined;
  return validGrowth(expected) && validGrowth(actual) && [...growthKeys].every(key => expected[key] === actual[key]);
}

function growthScope(room, policy) {
  const scope = policy?.rooms?.[room?.roomId];
  return room?.status === 'LIVING' && room.endedAt === null && positive(room.startedAt) && room.startedAt === scope?.startedAt &&
    Array.isArray(room.accountIds) && room.accountIds.length && room.accountIds.every(id => scope.accounts?.[id]) &&
    validVersion(policy.policyVersion) && validVersion(policy.settingsVersion) && Array.isArray(policy.actions);
}

function completeRule(rule) {
  return growthAmount(rule?.maxValueFen) && positive(rule.maxIncreaseBps) && rule.maxIncreaseBps <= 10_000 &&
    growthAmount(rule.maxIncreaseFen) && growthAmount(rule.maxRoomIncreaseFen) && growthAmount(rule.maxAccountIncreaseFen);
}

export function accountFunding(policy, room, accountId, manual) {
  const scope = policy?.rooms?.[room.roomId];
  if (!scope || scope.startedAt !== room.startedAt) return null;
  const split = Object.hasOwn(policy, 'manualLimits');
  const listed = policy.fundAccountMode === 'listed';
  if (policy.fundAccountMode !== undefined && (!listed || !split)) return null;
  const separate = manual && split;
  const remaining = (separate ? scope.manualAccounts : scope.accounts)?.[accountId];
  const override = (separate ? scope.manualAccountLimits : scope.accountLimits)?.[accountId];
  if (!remaining || listed && !override) return null;
  const limits = separate ? policy.manualLimits : policy.managedLimits;
  const rules = {};
  for (const field of ['budgetFen', 'bidFen']) {
    const rule = limits?.[field];
    const local = override?.[field];
    if (!rule || listed && !local) continue;
    const cap = field === 'budgetFen' ? policy.maxBudgetFen : policy.maxBidFen;
    if (!completeRule(rule) || local && !completeRule(local) || !growthAmount(cap) || !money(remaining[field])) continue;
    const effective = {...rule, maxValueFen: Math.min(rule.maxValueFen, cap)};
    if (local) for (const key of Object.keys(effective)) effective[key] = Math.min(effective[key], local[key]);
    rules[field] = effective;
  }
  return {rules, remaining, listed, source: listed ? '按分户名单' : override ? '分户限额' : '沿用项目限额'};
}

export function fundingText(funding, fields, growth) {
  if (!funding) return '本户额度待核实，暂不可上调或开启。';
  const {rules, remaining, source, listed} = funding;
  return source + '。' + fields.map(field => {
    const label = field === 'budgetFen' ? '预算' : '出价';
    if (!rules[field]) return label + (listed ? '未获分户授权。' : '未配置，不可上调。');
    const {grant, receipts, id} = growth ?? {};
    let left = remaining[field];
    if (grant) {
      if (field === 'budgetFen' ? grant.allowBudget === false : !grant.allowBid && !grant.allowRate) {
        return label + ' · 本场未授权上调。';
      }
      const roomUsed = receipts?.room?.[field], accountUsed = receipts?.accounts?.[id]?.[field];
      left = money(roomUsed) && money(accountUsed) && growthAmount(grant.maxRoomIncreaseFen) && growthAmount(grant.maxAccountIncreaseFen)
        ? Math.max(0, Math.min(left, grant.maxRoomIncreaseFen - roomUsed, grant.maxAccountIncreaseFen - accountUsed)) : null;
    }
    return label + ' · ' + effectiveCaps(rules[field], grant ?? {}, field) +
      '累计上调可用 ' + (roomMoney(left) ?? '待核实') + '。';
  }).join(' ');
}

function growthAllowed(policy, action, room) {
  const field = action === 'rate' ? 'bidFen' : action;
  if (!policy.actions.includes(action) || !completeRule(policy.managedLimits?.[field])) return false;
  return room.accountIds.some(id => accountFunding(policy, room, id, false)?.rules[field]);
}

function growthIssue(grant, room, policy, now) {
  if (!validGrowth(grant)) return '增长授权信息不完整，请重新核对。';
  if (!positive(now) || grant.expiresAt <= now || grant.expiresAt > latestExpiry(grant, now)) return '增长授权已到期或有效期异常。';
  if (grant.plannedEndAt <= now) return '已到计划下播时间，请重新核对。';
  if (!growthScope(room, policy) || grant.policyVersion !== policy.policyVersion || grant.settingsVersion !== policy.settingsVersion) {
    return '本场权限、项目或投放设置已变化，请关闭后重新核对。';
  }
  const spend = growthSpend(room);
  if (!money(spend) || grant.maxRoomSpendFen <= spend) return '本场消耗待核实或已达上限。';
  if (grant.autonomous) {
    if (grant.allowBudget !== false && !growthAllowed(policy, 'budgetFen', room)) return '企业预算额度不完整或项目未授权调整预算。' + configuration;
    if (grant.allowBid && !growthAllowed(policy, 'bidFen', room)) return '企业出价额度不完整或项目未授权调整出价。' + configuration;
    return '';
  }
  if (growthExtras.some(([key, , action]) => grant[key] && !growthAllowed(policy, action, room))) return '所选动作超出当前项目授权。';
  if (grant.mode !== 'shadow' && !growthAllowed(policy, 'budgetFen', room) && !growthExtras.some(([key]) => grant[key])) {
    return '未取得预算上调额度，请核对项目和投放设置。';
  }
  return '';
}

function growthVersions(element, grant) {
  const version = (label, value) => Object.assign(element('span', '', label + ' ' + value.slice(0, 12)), {title: value});
  return element('p', 'growth-versions form-message', version('项目版本', grant.policyVersion), version('设置版本', grant.settingsVersion));
}

function growthRecord({element, timestamp}, session, now) {
  if (!session.accountIds) return [];
  const grant = session.growth;
  if (grant === undefined) return [element('p', 'muted', '本场未附加增长授权，按原托管范围执行。')];
  if (!validGrowth(grant)) return [element('p', 'control-impact', '本场增长授权信息待核实。')];
  const selection = growthSelection(grant);
  const scope = growthExtras.filter(([key]) => grant[key]).map(([, label]) => label);
  const status = session.state !== 'running' ? ' · 已停止' : grant.expiresAt <= now ? ' · 已到期' :
    grant.plannedEndAt <= now ? ' · 已到计划下播时间' : '';
  const record = element('section', 'growth-record', element('strong', '', '本场增长授权 · ' + growthLabels.get(selection) + status),
    element('p', '', grant.trial ? '本场是否允许首次上调日预算，按试验分组核定。' : growthGuidance.get(selection)),
    element('p', '', '有效至 ' + timestamp(grant.expiresAt) + '（北京时间），下播或停止托管即失效。'),
    element('p', '', grant.autonomous ? autonomousPricing(grant) : '额外许可 · ' + (scope.join('、') || '无')),
    element('p', '', growthLimits.map(([key, label]) => label + ' ' + roomMoney(grant[key])).join(' · ')));
  if (grant.plannedEndAt) record.append(element('p', '', '计划下播 ' + timestamp(grant.plannedEndAt) + '（北京时间）'));
  if (grant.trial) {
    const trial = session.growthTrial;
    const label = validTrial(grant, trial) ?
      (trial.group === 'assisted' ? '实验组' : '对照组') + (trial.allowIncrease ? ' · 仅允许首次上调日预算' : ' · 仅观察') :
      '分组待核实';
    record.append(element('p', '', (grant.trial === 'aa' ? 'A/A' : 'A/B') + ' 试验 · ' + label));
  }
  record.append(growthVersions(element, grant));
  return [record];
}

const growthGuidance = new Map([
  ['', '仅按原托管范围降风险，不增加预算、提价或上调溢价。'],
  ['shadow', '仅记录建议和核算结果，不执行增长操作、下调或暂停。独立授权的止损仍然有效。'],
  ['manual', '按 AI 托管额度生成方案，每次增长均需在本场托管记录中逐笔确认，过期未确认则跳过。'],
  ['first', '本场最多自动增加一次日预算，不调整总预算或定向溢价任务。'],
  ['continuous', '允许多次自动增加日预算，每次均须重新核实效果和剩余额度。'],
  ['autonomous', 'AI 按项目权限降险，仅按所选动作放量。实际调控不逐笔确认，不自动开启广告，不调整溢价。'],
  ['autonomousShadow', '按本场纯 AI 托管规则模拟选档，仅记录判断，不提交任何广告调控。独立授权的止损仍然有效。'],
]);

function autonomousPricing(grant) {
  if (grant.allowBudget === false) return grant.mode === 'shadow' ?
    '仅模拟提价，不加预算，每次最多 2%。' : '只提价，不加预算。每次自动提价最多 2%，仍可按授权降险。';
  const scope = growthActions.get(authorizedAction(grant)) + '。';
  if (grant.mode === 'shadow') return scope + (grant.allowBid ? '包含模拟提价，每次最多 2%。' : '不模拟提价。');
  return scope + (grant.allowBid ? '已另行授权自动上调出价，每次最多 2%，不逐笔确认。' : '未授权自动上调出价。');
}

function effectiveCaps(rule, grant, action) {
  const cap = key => Math.min(rule[key], growthAmount(grant[key]) ? grant[key] : Infinity);
  const once = Math.min(cap('maxIncreaseFen'), cap('maxRoomIncreaseFen'), cap('maxAccountIncreaseFen'));
  const bps = grant.autonomous ? Math.min(rule.maxIncreaseBps, action === 'budgetFen' ? 1000 : 200) : rule.maxIncreaseBps;
  return '单次最多 ' + roomMoney(once) + ' 且不超过 ' + bps / 100 + '%，本场累计 ' +
    roomMoney(cap('maxRoomIncreaseFen')) + '，单户累计 ' + roomMoney(cap('maxAccountIncreaseFen')) +
    '，调整后最高 ' + roomMoney(rule.maxValueFen) + '。';
}

function growthEditor({element, timestamp, growthCheck}, {room: initial, policy: project, amountInFen, describeMode, renderRoomGoal}, panel, summary) {
  const input = (key, type) => Object.assign(element('input', ''), {
    id: 'growth-' + key, name: 'growth.' + key, type, autocomplete: 'off',
  });
  const select = (key, values) => Object.assign(element('select', '',
    ...Array.from(values, ([value, label]) => new Option(label, value))), {id: 'growth-' + key, name: 'growth.' + key});
  const field = (label, control) => element('label', 'control-field', label, control);
  const check = (control, label) => element('label', 'control-check', control, label);
  const mode = select('mode', growthLabels);
  const actions = select('actions', growthActions);
  const actionLabel = field('纯 AI 增长动作', actions);
  const trial = select('trial', [['', '不参与'], ['aa', 'A/A · 两组均观察'], ['ab', 'A/B · 仅实验组可放量']]);
  const duration = Object.assign(input('durationMinutes', 'text'), {inputMode: 'numeric', placeholder: '1 至 120'});
  const planned = input('plannedEndAt', 'datetime-local'), plannedLabel = element('span', ''), timing = element('p', 'form-message');
  const limits = growthLimits.map(([key, label]) => ({
    key, label, node: Object.assign(input(key, 'text'), {inputMode: 'decimal', placeholder: '最多两位小数'}),
  }));
  const extras = growthExtras.map(([key, label, action]) => {
    const node = input(key, 'checkbox'), caption = element('span', '');
    return {key, label, available: growthAllowed(project, action, initial), node, caption, field: check(node, caption)};
  });
  const allowBudget = growthAllowed(project, 'budgetFen', initial);
  const allowBid = growthAllowed(project, 'bidFen', initial);
  for (const option of actions.options) {
    option.disabled = !!option.value && (option.value !== 'bid' && !allowBudget || option.value !== 'budget' && !allowBid);
  }
  const guidance = element('p', 'form-message');
  const experiment = element('div', 'growth-trial', field('首次放量试验', trial),
    element('p', 'form-message', 'A/B 需先完成 A/A 核验。中心按场次和共享广告户固定分组，重新授权不改变分组。'));
  const priceHelp = element('p', 'form-message');
  const pricing = element('div', 'growth-pricing', ...extras.map(item => item.field));
  const setup = element('p', 'control-impact');
  const readiness = element('div', 'growth-caps', element('strong', '', '当前放量条件'),
    growthCheck ?? element('p', 'form-message', '本场预检数据待核实，当前不能放量。'));
  const current = element('p', 'form-message');
  const budget = element('p', ''), price = element('p', ''), steps = element('p', 'form-message');
  const accounts = element('details', 'growth-accounts', element('summary', '', project.fundAccountMode === 'listed' ?
    '查看 AI 分户名单（未授权的户或类型不可上调）' : '查看本场各户 AI 上调额度'));
  const breakdown = element('div', 'growth-caps');
  accounts.append(breakdown);
  accounts.addEventListener('toggle', () => { if (panel.open && accounts.open) renderRoomGoal(); });
  function renderAccounts(policy, grant) {
    if (!accounts.open) return;
    const receipts = policy?.rooms?.[initial.roomId]?.growthUsage?.receipts;
    const items = initial.accountIds.map(id => '广告户 ' + id + ' · ' +
      fundingText(accountFunding(policy, initial, id, false), ['budgetFen', 'bidFen'], {grant, receipts, id}));
    if (items.length !== breakdown.childElementCount) breakdown.replaceChildren(...items.map(item => element('p', '', item)));
    else items.forEach((text, index) => setText(breakdown.children[index], text));
  }
  const confirm = input('confirm', 'checkbox'), consent = element('span', '');
  const reference = element('p', 'form-message', '首次试运行可按授权将单次、本场累计、单户累计上调上限各设为 100 元。总消耗和单户风险上限须另行核定。');
  const terms = element('div', 'growth-terms', experiment, readiness, actionLabel, pricing, priceHelp, setup, current, reference,
    element('div', 'growth-fields', ...limits.map(({label, node}) => field(label + '（元）', node)), field('增长有效期（分钟）', duration)),
    field(plannedLabel, planned), timing,
    element('div', 'growth-caps', element('strong', '', 'AI 托管 · 本场和企业额度取较低值'), budget, price, steps, accounts),
    growthVersions(element, project), check(confirm, consent));
  const enableHelp = element('p', 'form-message', '开启广告需在「风险与接管」单独授权限额试投，试投与整场增长互斥。');
  const body = element('fieldset', 'growth-body', field('增长方式', mode), guidance, terms, enableHelp);
  panel.append(body);
  mode.addEventListener('input', () => {
    describeMode(autonomousModes.get(mode.value) ?? mode.value, autonomousModes.has(mode.value));
    for (const {node} of extras) node.checked = false;
    actions.value = '';
    trial.value = '';
    confirm.checked = false;
  });
  let reviewed;
  return ({room, goal, policy, now, disabled}) => {
    body.disabled = disabled;
    const selected = mode.value;
    const autonomous = autonomousModes.has(selected);
    const action = autonomous && actions.selectedOptions[0]?.disabled === false && growthActions.has(actions.value) ? actions.value : '';
    setText(summary, growthSummary(selected) + (action ? ' · ' + growthActions.get(action) : ''));
    setText(guidance, growthGuidance.get(selected));
    enableHelp.hidden = planned.required = autonomous;
    terms.hidden = !selected;
    if (!selected) return {};
    experiment.hidden = selected !== 'first';
    readiness.hidden = actionLabel.hidden = reference.hidden = !autonomous;
    pricing.hidden = !advanced(selected);
    priceHelp.hidden = !autonomous && pricing.hidden;
    const grant = {mode: autonomousModes.get(selected) ?? selected, ...(autonomous && {autonomous: true}),
      allowEnable: false, policyVersion: project.policyVersion, settingsVersion: project.settingsVersion};
    if (!experiment.hidden && trial.value) grant.trial = trial.value;
    const shadow = grant.mode === 'shadow';
    for (const {key, node, available, caption, field, label} of extras) {
      node.disabled = pricing.hidden || !available;
      setText(caption, '允许' + label + (available ? '' : '（未取得额度）'));
      grant[key] = !node.disabled && node.checked;
    }
    if (action === 'bid' || action === 'both') grant.allowBid = true;
    if (action === 'bid') grant.allowBudget = false;
    setText(priceHelp, autonomous ?
      (shadow ? '仅模拟所选动作，不模拟开启广告或调整溢价。' :
        '只在授权范围内自动放量，不逐笔确认。' + (grant.allowBid ? '每次提价最多 2%。' : '')) :
      '提价每次最多 2%，溢价按父项目出价折算，每次上调 1 至 2 个百分点。两项均须逐笔人工确认。');
    setup.hidden = !autonomous || allowBudget && allowBid;
    if (!setup.hidden) setText(setup, (allowBudget ? '出价额度或权限不足，可选择“只加日预算”。' : allowBid ?
      '预算额度或权限不足，可单独选择“只提价，不加预算”。' : '预算和出价额度或权限不足，暂不能授权纯 AI 放量或模拟。') + configuration);
    let error = autonomous && !action ? '请明确选择本场纯 AI 增长动作。' : '';
    for (const {key, label, node} of limits) {
      grant[key] = amountInFen(node.id);
      const invalid = !growthAmount(grant[key]);
      node.setAttribute('aria-invalid', String(!!node.value && invalid));
      if (invalid) error ||= '请填写有效的' + label + '，金额须为正数，最多两位小数。';
    }
    if (grant.maxIncreaseFen > Math.min(grant.maxRoomIncreaseFen, grant.maxAccountIncreaseFen)) {
      error ||= '单次上调金额不能超过本场或单户累计上限。';
    }
    const minutes = /^[1-9]\d{0,2}$/u.test(duration.value.trim()) ? Number(duration.value) : 0;
    duration.placeholder = '1 至 ' + maximumMinutes(autonomous);
    const invalidDuration = !minutes || minutes > maximumMinutes(autonomous);
    duration.setAttribute('aria-invalid', String(!!duration.value && invalidDuration));
    if (invalidDuration) error ||= '请填写 ' + duration.placeholder + ' 分钟的整数有效期。';
    setText(plannedLabel, '计划下播时间（北京时间，' + (autonomous ? '必填' : '选填') + '）');
    if (planned.value) grant.plannedEndAt = Date.parse(planned.value + '+08:00');
    const invalidEnd = planned.validity.badInput || (autonomous || !!planned.value) && !(grant.plannedEndAt > now);
    planned.setAttribute('aria-invalid', String(invalidEnd));
    if (invalidEnd) error ||= '请填写晚于当前时间的计划下播时间' + (autonomous ? '。' : '，或留空。');
    renderAccounts(policy, autonomous && !action ? null : grant);
    const spend = growthSpend(room);
    const balance = money(spend) && growthAmount(grant.maxRoomSpendFen) ?
      '，总消耗上限扣除已消耗后剩余 ' + roomMoney(Math.max(0, grant.maxRoomSpendFen - spend)) + '，还需扣除在投和在途预算' : '';
    setText(current, '本场已消耗 ' + (roomMoney(spend) ?? '待核实') + balance +
      '。风险核算包含授权前消耗、在投广告剩余预算及在途上调。原预算较大可能占满额度。必要字段缺失或风险达到上限时不放量，保留原托管，不会因此自动停投。');
    setText(budget, grant.allowBudget === false ? '日预算 · 本场禁止上调。' :
      allowBudget ? '预算 · ' + effectiveCaps(project.managedLimits.budgetFen, grant, 'budgetFen') : '未取得预算上调额度。');
    price.hidden = !grant.allowBid && !grant.allowRate && !(autonomous && !action && allowBid);
    if (!price.hidden) setText(price, (autonomous ? '出价' : '出价与溢价') + ' · ' + effectiveCaps(project.managedLimits.bidFen, grant, 'bidFen'));
    const step = autonomous ? '日预算单次上调不超过 10%。' : '日预算单次上调不超过 5%。';
    setText(steps, (autonomous ? '只累计上调增量，预算和出价分别累计。每轮最多选一项。' : '') +
      (!allowBudget || grant.allowBudget === false ? '' : step + '标准版单元预算最少调整 100 元，按比例或额度不足 100 元时跳过。') +
      '实际金额还受分户限额、剩余额度和风险上限限制。');
    const review = JSON.stringify([goal, grant, minutes, autonomous && nextMidnight(now)]);
    if (reviewed !== review) confirm.checked = false;
    reviewed = review;
    grant.expiresAt = Math.min(now + minutes * minute, latestExpiry(grant, now));
    const preview = autonomous && !invalidEnd && !invalidDuration ? '预计有效至 ' + timestamp(grant.expiresAt) + '（北京时间）。' : '';
    setText(timing, autonomous ? preview + '授权从提交时起最长 12 小时，最晚至计划下播或北京时间次日零点，提前下播即失效。' :
      '计划时间用于核对目标进度，到时停止增长。授权从提交时起算，最晚至本场下播。');
    if (room?.roomId !== initial.roomId || room.startedAt !== initial.startedAt) error = '场次已变化，请关闭后重新核对。';
    error ||= growthIssue(grant, room, policy, now);
    if (!goal) error ||= '请先填写本场经营目标。';
    if (error) confirm.checked = false;
    confirm.disabled = !!error;
    const observing = shadow || grant.trial === 'aa';
    const trialLabel = grant.trial ? (grant.trial === 'aa' ? ' A/A 试验' : ' A/B 试验') : '';
    const consequence = autonomous ? '（' + growthActions.get(action) + '）' + (shadow ? '，不提交广告调控。' :
      '，允许 AI 在额度内自动调控和降险，不逐笔确认，接受实际消耗。') :
      observing ? '，仅观察增长建议。' : '，接受增长操作产生的实际消耗。';
    setText(consent, autonomous && !action ? '请先选择本场纯 AI 增长动作。' :
      '我已核对全部关联户、风险上限和期限，确认' + growthLabels.get(selected) + trialLabel + consequence);
    return error || !confirm.checked ? {error: error || '请核对并确认本场增长授权。'} : {growth: grant};
  };
}

export function createGrowthAuthorization(options) {
  const {element} = options;
  let section, read;
  function clear() {
    section?.remove();
    section = read = undefined;
  }
  function open(context) {
    clear();
    const {room, policy, renderRoomGoal} = context;
    const impact = byId('room-goal-impact');
    if (!growthScope(room, policy)) {
      section = element('p', 'form-message', '本场增长与纯 AI 托管暂不可用。请核对项目、投放设置版本和关联户权限。' + configuration);
    } else {
      const summary = element('summary', '', growthSummary(''));
      const panel = element('details', 'growth-options', summary);
      panel.addEventListener('toggle', () => {
        if (section !== panel || !panel.open || read) return;
        read = growthEditor(options, context, panel, summary);
        renderRoomGoal();
      });
      section = panel;
    }
    impact.before(section);
  }
  return {open, clear, read: state => read?.(state) ?? {}, matches: growthMatches, issue: growthIssue,
    record: (session, now) => growthRecord(options, session, now)};
}

export function createDesk(options) {
  const {element, clock, timestamp} = options;
  const layout = setupLayout();
  const feed = createFeed(options);
  const speed = createSpeed(options);
  const {update: readiness, growthCheck} = createReadiness(options);
  const allocation = byId('desk-allocation');
  const recent = new Map();
  let current = null, identity = null, lastAllocation;

  function receipts(rows) {
    for (const row of rows) {
      const {target, requestId, source, state, createdAt, sentAt, observedAt} = row;
      if (!current || target.roomId !== current || !['managed', 'manual'].includes(source) ||
          !timestamp(createdAt) || state === 'prepared') continue;
      const phase = state === 'verified' ? 'verified' : ['pending', 'partial'].includes(state) ? 'unconfirmed' : 'failed';
      const action = target.budgetFen !== undefined ? 'budget' : target.bidFen !== undefined ? 'bid' :
        target.rate !== undefined ? 'adjust' : target.enabled ? 'enable' : 'pause';
      if (recent.get(requestId)?.phase === 'verified' && phase !== 'verified') continue;
      if (!recent.has(requestId) && recent.size >= 100) recent.delete(recent.keys().next().value);
      recent.set(requestId, {id: 'receipt-' + requestId, kind: source, action, phase, requestId,
        accountId: target.accountId, targetId: target.id, edition: target.edition, reason: row.message,
        at: createdAt, sentAt, receivedAt: phase === 'verified' ? observedAt : null,
        recordedAt: observedAt ?? sentAt ?? createdAt, previous: row.previous, next: target.rate ?? target.enabled ?? target.budgetFen ?? target.bidFen});
    }
  }

  function rate(value) {
    const label = element('span', 'desk-rate-label', '消耗速度');
    const amount = element('span', 'desk-rate-value', roomMoney(value?.fen) ?? '—');
    const rate = element('span', 'desk-rate', label, element('span', '', amount, element('small', '', ' / 分钟')));
    rate.title = money(value?.fen) ? timestamp(value.from) + ' 至 ' + clock(value.through) + ' 的平均每分钟消耗' : '暂无连续、完整的消耗采样';
    return rate;
  }

  function allocationRows(room, accounts, reports) {
    const rows = reports ? accounts.map(({accountId, name}) => ({accountId, name, ...reports.get(accountId)}))
      .sort((a, b) => b.fen - a.fen) : [];
    const key = JSON.stringify([room?.roomId, room?.sessionSpendFen, rows]);
    if (key === lastAllocation) return;
    lastAllocation = key;
    allocation.hidden = !room;
    const visible = rows.slice(0, 4);
    const total = room?.sessionSpendFen;
    const coverage = rows.length > 4 ? '前 4 户 / 共 ' + rows.length + ' 户' : '本场占比';
    setText(byId('allocation-coverage'), !rows.length ? '' : total === 0 ? '暂无消耗' : coverage);
    const content = visible.map(({accountId, name, fen, at}) => {
      const bar = element('progress', '');
      bar.max = total || 1;
      bar.value = fen;
      bar.setAttribute('aria-label', name || accountId);
      const ratio = total ? (fen / total * 100).toFixed(1) + '%' : '—';
      const row = element('div', 'allocation-row', element('span', 'allocation-name', name || accountId),
        element('b', '', roomMoney(fen)), element('span', 'allocation-share', ratio), bar);
      row.title = [name, accountId, '采样 ' + timestamp(at)].filter(Boolean).join(' · ');
      return row;
    });
    if (room && !rows.length) content.push(element('p', 'allocation-empty', '分户数据待核实，暂不计算占比'));
    byId('allocation-list').replaceChildren(...content);
  }

  function show(room, accounts, reports, fresh, offline) {
    const scope = room && JSON.stringify([room.roomId, room.startedAt, room.anchorId, room.awemeId, accounts.map(row => row.accountId).sort()]);
    const changed = scope !== identity;
    identity = scope;
    current = room?.roomId ?? null;
    layout(!!room, changed);
    const intervals = room && (fresh || offline) ? spendIntervals(room) : [];
    speed(room, intervals, offline);
    allocationRows(room, accounts, reports);
    if (changed) {
      readiness(null, null);
      recent.clear();
      feed([], room ? '正在读取本场动态…' : '', '', false, true);
    }
    return fresh && (room.spendComplete === true || room.partial === false) ? intervals.at(-1) : undefined;
  }

  function activity({room, accounts, controls, managed, managedOnly, demo, available, ready, supported, data}) {
    if (!room || room.roomId !== current) return;
    const names = new Map(accounts.map(row => [row.accountId, row.name]));
    const valid = available && data?.roomId === current && data.startedAt === room.startedAt && Array.isArray(data.records);
    const rows = [];
    const seen = new Set();
    const fullRoom = names.size > 0 && names.size === room.accountIds?.length &&
      room.accountIds.every(id => names.has(id) && (demo || controls.includes(id) && managed.includes(id)));
    const allowed = row => {
      if (row.accountId === null) return row.kind === 'analysis' || fullRoom && row.kind === 'managed' && row.action === 'hold';
      if (!names.has(row.accountId)) return false;
      if (demo) return true;
      if (row.kind === 'manual' && managedOnly) return false;
      if (row.kind === 'managed' && !managed.includes(row.accountId)) return false;
      return controls.includes(row.accountId);
    };
    if (!valid || !data.limited && !data.warning) recent.clear();
    if (valid) {
      const known = new Set(data.records.filter(row => row?.requestId && allowed(row)).map(row => row.requestId));
      for (const [id, receipt] of recent) {
        if (known.has(id) || !allowed(receipt) || receipt.at < room.startedAt) recent.delete(id);
      }
      for (const row of [...data.records, ...recent.values()]) {
        if (!row?.id || seen.has(row.id) || !sources.has(row.kind) || !phases.has(row.phase) ||
            !timestamp(row.recordedAt) || !timestamp(eventTime(row)) || eventTime(row) < room.startedAt ||
            eventTime(row) > row.recordedAt || typeof row.reason !== 'string') continue;
        if (!allowed(row)) continue;
        seen.add(row.id);
        rows.push({...row, name: row.accountId === null && row.kind === 'managed' ? '整个直播间' : names.get(row.accountId)});
      }
    }
    const platform = valid && supported && ready && (!demo || data.platform) ?
      platformActivity(data.platform, room, names, timestamp) : null;
    if (platform) rows.push(...platform.rows);
    rows.sort((a, b) => eventTime(b) - eventTime(a));
    showManagedActivity(rows, clock, options.editions);
    const limited = valid && data.limited && controls.some(id => names.has(id));
    const issue = valid && data.warning ? '部分本机记录可能缺失' : limited ? '本机记录不完整，可在投放明细中查看调控历史' : '';
    const status = !available ? '场次或授权信息待核实，动态已隐藏' : !supported ? '当前客户端未提供本场动态' :
      !ready ? '正在读取本场动态…' : !valid ? '本机暂无可读取的本场记录' : rows.length ? '' : issue;
    const note = rows.length && issue ? issue : valid && data.truncated ? '本机仅显示最近 100 条记录中的可见动态' : '';
    feed(rows, status, note, demo, false, platform, timestamp(room.observedAt)?.slice(0, 10));
  }
  return {rate, show, activity, receipts, readiness, growth: createGrowthAuthorization({...options, growthCheck})};
}
