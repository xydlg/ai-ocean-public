import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createDecisionCapture} from './decision-capture.mjs';
import {releaseBuild} from './center-version.mjs';
import {decisionEffects} from './decision-effects.mjs';
import {decisionProcess} from './decision-steps.mjs';
import {decisionHolds} from './decision-holds.mjs';
import {gradeDecision} from './decision-grade.mjs';
import {applyDecisionContext} from './decision-context.mjs';
import {decisionPhases, phaseSummary} from './decision-phases.mjs';
import {controlReview} from './decision-control.mjs';
import {boostReview, boostSummary} from './decision-boost.mjs';

const company = 'orgalpha';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function identity(room) {
  const a = room.orderAnalysis;
  return hash([company, room.roomId, room.startedAt, room.endedAt, room.anchorId, room.awemeId,
    room.accountIds.toSorted(), room.binding, room.seal, room.corrected, room.mature,
    a ? [a.count, a.spendFen, a.targetCostFen, a.targetCount] : [room.sessionSpendFen, room.orderCount]]);
}

const checksum = r => hash([company, r.roomId, r.seal, r.status, r.source, r.availableAt, r.recordedAt, r.payload]);
const valid = (r, at) => r && r.recordedAt <= at && r.availableAt <= at && checksum(r) === r.digest;
const newer = (r, at) => r?.recordedAt > at && valid(r, r.recordedAt);
const affected = (group, notes) => notes.some(row => row.reason?.code === 'closing' &&
  row.changes.some(change => group.changes.some(item => isDeepStrictEqual(item, change))));

function processReadings(facts, captured) {
  if (!captured?.length) return facts;
  if (!facts?.length) return captured;
  // 两端已合并采样，企业甲的窗口另存暂停区间。逐笔回放须保留其到达时间。
  if (company === 'orgbravo') return facts;
  const pauses = captured.filter(p => p.status === 'PAUSE');
  return pauses.length ? [...facts, ...pauses].sort((a, b) => a.evidenceAt - b.evidenceAt) : facts;
}

export function createDecisionJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_decision_history (
    roomId TEXT PRIMARY KEY, seal TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
    availableAt INTEGER NOT NULL, recordedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_decision_versions (
    roomId TEXT NOT NULL, seal TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
    availableAt INTEGER NOT NULL, recordedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT PRIMARY KEY
  ) STRICT, WITHOUT ROWID`);
  const archive = db.prepare(`INSERT OR IGNORE INTO knowledge_decision_versions
    SELECT * FROM knowledge_decision_history WHERE roomId=? AND digest=?`);
  const capture = createDecisionCapture(db, company);
  const find = db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?');
  const insert = db.prepare('INSERT OR REPLACE INTO knowledge_decision_history VALUES(?,?,?,?,?,?,?,?)');
  function write(row, at) {
    const saved = {...row, recordedAt: at};
    insert.run(row.roomId, row.seal, row.status, row.source, row.availableAt, at, row.payload, checksum(saved));
  }

  function defer(room, at) {
    if (room.status !== 'END') return;
    const prior = find.get(room.roomId);
    if (newer(prior, at)) return;
    if (valid(prior, at) && (prior.source || JSON.parse(prior.payload).version === releaseBuild)) return;
    write({roomId: room.roomId, seal: identity(room), status: room.pendingReason ?? 'pending',
      source: '', availableAt: at, payload: JSON.stringify({version: releaseBuild, records: [], holds: []})}, at);
  }

  function record({room, evidence, source, facts, sequences, availableAt, at}) {
    if (!Number.isSafeInteger(availableAt) || availableAt < room.endedAt || availableAt > at) return defer(room, at);
    const {roomId} = room;
    const seal = identity(room);
    const prior = find.get(roomId);
    if (newer(prior, at)) return;
    const scheduled = source.sequenceMeta?.reservations?.length > 0;
    const status = room.historyOnly && room.corrected || room.reportRegressed ? 'quarantine' :
      !room.mature ? 'pending' : sequences.length || scheduled ? 'analyzed' : 'empty';
    const captured = sequences.length ? capture.read(room, at) : [];
    const readings = processReadings(facts, captured);
    const stamp = hash([releaseBuild, captured, !!room.verifiedProcessArchive, seal, status, sequences, source.complete, source.ownerEvidence,
      ...(scheduled ? [source.sequenceMeta.inferredReservations, source.sequenceMeta.blocks] : []),
      source.events, source.interference, source.sequenceMeta?.reservations, evidence.operatorCorrectionFrom, evidence.interruptions, facts]);
    const intact = valid(prior, at);
    const same = intact && prior.seal === seal;
    if (same && prior.source === stamp) return scheduled ? JSON.parse(prior.payload).boosts : undefined;
    if (intact && prior.source && !sequences.length && !scheduled && (!source.complete ||
        same && (prior.status === status || prior.status === 'analyzed' && status === 'empty'))) {
      const stored = JSON.parse(prior.payload);
      if (stored.records.length || stored.boosts?.length) return;
    }
    const scene = {...evidence, company};
    const records = sequences.map(episode => {
      const grade = gradeDecision(scene, episode);
      const steps = decisionProcess({room: scene, episode, facts: readings, at});
      const input = {room: scene, episode, grade, steps, facts: readings, source};
      const phases = decisionPhases(input);
      const control = controlReview(input);
      return {episode, grade, steps, effects: decisionEffects(scene, episode, grade),
        ...(phases.length && {phases}), ...(control && {control})};
    });
    const holds = decisionHolds({room: scene, episodes: sequences, facts, source, at});
    const boosts = boostReview({room: scene, source, facts, sequences, at});
    const payload = JSON.stringify({version: releaseBuild, records, holds,
      ...(boosts.length && {boosts}),
    });
    if (same && prior.payload === payload && prior.status === status) return boosts;
    if (valid(prior, at) && prior.source && prior.payload !== payload && (JSON.parse(prior.payload).records.length || JSON.parse(prior.payload).boosts?.length)) {
      archive.run(roomId, prior.digest);
    }
    write({roomId, seal, status, source: stamp, availableAt, payload}, at);
    return boosts;
  }

  function study(sessions, at, reference) {
    for (const room of sessions) {
      if (!room.episodes.length || room.status !== 'END') continue;
      const saved = find.get(room.roomId);
      if (!valid(saved, at) || !['analyzed', 'pending'].includes(saved.status) || saved.seal !== identity(room) ||
          reference && (!room.mature || saved.status !== 'analyzed' || saved.availableAt >= reference.startedAt ||
            room.endedAt >= reference.startedAt)) continue;
      const data = JSON.parse(saved.payload);
      if (data.version !== releaseBuild) continue;
      const records = new Map(data.records.map(record => [record.episode.id, record]));
      const notes = new Map();
      for (const row of room.episodes) {
        const record = records.get(row.id);
        if (!record || row.closing || row.reason?.code === 'closing' || row.strategy === 'closing' ||
            row.strategy === 'managed' || !row.complete || row.ownerEvidence ||
            !isDeepStrictEqual(record.episode.changes, row.changes) || !isDeepStrictEqual(record.episode.windows, row.windows) ||
            record.episode.strategy !== row.strategy || record.grade.level === 'closing') continue;
        const phase = record.phases?.length ? phaseSummary(record.phases) : '';
        const control = record.control?.text;
        const effect = record.grade.signals.windows.length && record.effects?.text;
        const note = {level: record.grade.level, ...(phase && {phase}), ...(control && {control}), ...(effect && {effect})};
        if (note.level === 'positive' && row.outcome !== 'support' || note.level === 'negative' && row.outcome !== 'against') continue;
        if (phase || control || effect) notes.set(row.id, note);
      }
      if (notes.size) room.decisionNotes = notes;
    }
  }

  function decorate(sessions, at, reference, annotations, targets) {
    const history = [];
    for (const room of sessions) {
      if (room.status !== 'END' || room.complete === false || room.identified === false) continue;
      const row = find.get(room.roomId);
      if (!valid(row, at) || row.seal !== identity(room)) continue;
      if (!reference && row.status === 'pending') {
        const summary = boostSummary(JSON.parse(row.payload).boosts, room.reservations ?? []);
        if (summary && room.nextCheck?.length + summary.length <= 390) room.nextCheck += summary;
      }
      if (!reference && row.status === 'pending' && room.settled && room.corrected && !room.historyOnly) {
        const steps = JSON.parse(row.payload).records.flatMap(r => r.steps);
        const restored = steps.filter(s => s.recovered).length;
        const note = '按回传时刻还原了' + restored + '笔操作前读数，结算有订正，仅供复盘，不验证效果。';
        const local = JSON.parse(row.payload).records.find(record => record.grade.signals?.basis === 'preSettlement' &&
          !affected(record.episode, annotations ? annotations(room) : room.episodes ?? []));
        for (const detail of [local?.effects?.text, restored ? note : '']) {
          if (detail && room.nextCheck?.length + detail.length <= 390) room.nextCheck += detail;
        }
      }
      if (!room.mature || row.status !== 'analyzed' ||
          reference && (row.availableAt >= reference.startedAt || room.endedAt >= reference.startedAt ||
            room.binding !== reference.binding || room.anchorId !== reference.anchorId ||
            room.awemeId !== reference.awemeId || company === 'orgalpha' && (
              room.orderAnalysis?.targetCostFen !== reference.orderAnalysis?.targetCostFen ||
              room.orderAnalysis?.targetCount !== reference.orderAnalysis?.targetCount))) continue;
      const {records, holds, boosts} = JSON.parse(row.payload);
      const notes = annotations ? annotations(room) : room.episodes ?? [];
      for (const record of records) {
        if (!affected(record.episode, notes)) continue;
        record.episode.closing = true;
        record.grade = gradeDecision(room, record.episode);
        record.effects = decisionEffects(room, record.episode, record.grade);
      }
      const annotated = notes.some(n => n.reason?.code === 'closing');
      const process = [];
      if (!annotated && boosts?.length && (!reference || room.reservations?.length)) {
        process.push(boostSummary(boosts, room.reservations ?? []));
      }
      const active = records.filter(r => !['closing', 'managed'].includes(r.episode.strategy) &&
        r.grade.level !== 'closing' && r.episode.complete && !r.episode.ownerEvidence &&
        (!reference || !r.episode.corrected && !r.episode.ambiguousPause));
      const phased = active.find(r => r.phases?.length && r.episode.changes.some(c => c.action === 'budget')) ??
        active.find(r => r.phases?.length);
      if (phased) process.push(phaseSummary(phased.phases));
      const control = active.find(r => r.control?.text) ?? records.find(r => r.control?.text && r.episode.ambiguousPause &&
        r.grade.level !== 'closing' && room.endedAt - r.episode.until > 30 * 60_000);
      if (control) process.push(control.control.text);
      history.push({room, availableAt: row.availableAt, records, process, holds: annotated ? [] : holds});
    }
    applyDecisionContext(history, company, reference, targets);
  }
  function windowReadings(room, facts, at) {
    if (facts !== undefined && !Array.isArray(facts)) return facts;
    if (room.company !== undefined && room.company !== company) return [];
    const points = capture.read(room, at) ?? [];
    const until = Math.min(at, room.evidenceAt ?? at, room.availableAt ?? at, room.endedAt - 1);
    const accounts = new Set(room.accountIds);
    const legacy = (facts ?? []).filter(point => point && Number.isSafeInteger(point.evidenceAt) &&
      point.evidenceAt >= room.startedAt && point.evidenceAt <= until &&
      (point.company === undefined || point.company === company) &&
      (point.roomId === undefined || point.roomId === room.roomId) &&
      (point.startedAt === undefined || point.startedAt === room.startedAt) &&
      (point.binding === undefined || point.binding === room.binding) &&
      (point.accountId === undefined || accounts.has(point.accountId)) &&
      (point.accountIds === undefined || Array.isArray(point.accountIds) && point.accountIds.length === accounts.size &&
        new Set(point.accountIds).size === accounts.size && point.accountIds.every(id => accounts.has(id))));
    if (!points.length) return legacy;
    // 相同截止点优先保留首次实测和分户起点，旧表原地标记的冲突由已封存的订正给出发现时间。
    const revised = new Set(points.filter(row => row.corrected).map(row => row.through));
    const result = [], seen = new Map();
    for (const point of points.concat(legacy).sort((a, b) => a.evidenceAt - b.evidenceAt)) {
      if (point.status === 'PAUSE' && company === 'orgalpha') continue;
      const value = point.paired ?? point;
      const prior = seen.get(value.through);
      const duplicate = prior && !point.reportRegressed && point.status !== 'PAUSE' &&
        prior.spendFen === value.spendFen && prior.orderCount === value.orderCount &&
        prior.payments === value.payments && (value.firstAt === undefined || prior.firstAt === value.firstAt) &&
        value.unmatchedSpendFen === prior.unmatchedSpendFen;
      if (duplicate && (!point.corrected || company === 'orgalpha' && point.corrected === 1 && revised.has(point.through))) continue;
      result.push(point);
      if (value.through) seen.set(value.through, value);
    }
    return result;
  }
  return {record, defer, decorate, study, windowReadings};
}
