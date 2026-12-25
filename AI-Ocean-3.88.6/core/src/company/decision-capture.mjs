import {createHash} from 'node:crypto';
import {consistentRoomSpend, nativeAdSamples} from './center-ad-samples.mjs';

export {nativeAdSamples};

// 保留短时间突发的上限。长场按已过的小时增加容量，序号连续，旧快照原样可读。
const capacity = (start, at) => 8192 * (1 + Math.floor((at - start) / 3_600_000));
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/u.test(value);
const freshMs = 300_000;
const time = n => Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000;
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const seal = row => digest([row.company, row.identity, row.seq, row.evidenceAt, row.payload]);

function identity(company, room) {
  if (!room || room.company !== undefined && room.company !== company || room.demo || room.mixed || room.conflict ||
      room.overlap || room.adConflict || room.incomplete || room.identified === false || room.complete === false ||
      !time(room.startedAt) || !id(room.roomId) || !id(room.anchorId) || typeof room.awemeId !== 'string' ||
      !room.awemeId || !Array.isArray(room.accountIds) || !room.accountIds.length || !room.accountIds.every(id) ||
      new Set(room.accountIds).size !== room.accountIds.length || !/^[a-f0-9]{64}$/u.test(room.binding)) return null;
  const a = room.orderAnalysis;
  if (company === 'orgalpha' && (a?.source !== 'ad' || a.scope !== 'room' || a.total !== room.accountIds.length ||
      a.covered !== a.total || a.from !== room.startedAt || !['auto', 'ad'].includes(a.mode) || room.adEligible === false)) return null;
  return digest(['decision-capture-v1', company, room.roomId, room.startedAt, room.anchorId, room.awemeId,
    room.accountIds.toSorted(), room.binding, company === 'orgalpha' && [a.mode, a.targetCostFen, a.targetCount]]);
}

function firstAdSample(room, through) {
  const native = room[nativeAdSamples] ?? room.adSamples;
  const samples = native ?? room.spendByAccount;
  if (room.accountIds.length === 1 && !native && !samples?.length) return through;
  if (!Array.isArray(samples) || samples.length !== room.accountIds.length) return null;
  const expected = new Set(room.accountIds);
  const {spendFen, count: total} = room.orderAnalysis;
  const scope = (room.adAttribution ?? room.orderAnalysis.adAttribution)?.scope;
  if (expected.size > 1 && !['account', 'room'].includes(scope)) return null;
  const roomOnly = expected.size > 1 && scope === 'room';
  if (roomOnly && !consistentRoomSpend(samples)) return null;
  let first = Infinity, last = 0, spend = 0, paid = 0;
  for (const row of samples) {
    if (!time(row?.at) || !expected.delete(row.accountId) || !count(row.fen) ||
        row.company !== undefined && row.company !== 'orgalpha' || native && !count(row.paid)) return null;
    first = Math.min(first, row.at);
    last = Math.max(last, row.at);
    if (roomOnly) {
      if (row.fen !== spendFen || native && row.paid !== total) return null;
    } else {
      spend += row.fen;
      if (native) paid += row.paid;
    }
  }
  if (!roomOnly && (spend !== spendFen || native && paid !== total)) return null;
  return last === through ? first : null;
}

function sample(company, room, at) {
  const {status, startedAt, observedAt, ordersAt} = room;
  if (!time(at) || !time(observedAt) || observedAt < startedAt || observedAt > at ||
      at - observedAt >= freshMs || room.endedAt !== null) return null;
  if (status === 'PAUSE') return {status, observedAt};
  if (status !== 'LIVING' || room.reportRegressed) return null;
  const ad = company === 'orgalpha';
  const basis = ad ? room.orderAnalysis : room.costBasis;
  if (!basis) return null;
  const {through, spendFen} = basis;
  const firstAt = ad ? firstAdSample(room, through) : basis.firstAt;
  const total = ad ? basis.count : basis.orderCount;
  if (!time(firstAt) || !time(through) || firstAt < startedAt || firstAt > through || through > observedAt ||
      room.accountIds.length === 1 && firstAt !== through || through - firstAt > 60_000 ||
      at - firstAt >= freshMs || !count(spendFen) || !count(total)) return null;
  const point = {status, observedAt, firstAt, through, spendFen, total};
  if (ad) return point;
  if (room.partial !== false || room.ordersPartial || !time(ordersAt) || ordersAt < through || ordersAt > at ||
      !count(basis.unmatchedSpendFen) || !count(room.sessionSpendFen) || !count(room.orderCount) ||
      room.orderCount < total || room.sessionSpendFen - spendFen !== basis.unmatchedSpendFen) return null;
  return {...point, ordersAt, unmatchedSpendFen: basis.unmatchedSpendFen, latestOrders: room.orderCount};
}

function regressed(a, b) {
  return b.through < a.through || b.spendFen < a.spendFen || b.total < a.total ||
    b.through === a.through && (b.firstAt !== a.firstAt || b.spendFen !== a.spendFen || b.total !== a.total) ||
    b.ordersAt !== undefined && (b.latestOrders < a.latestOrders ||
      b.spendFen + b.unmatchedSpendFen < a.spendFen + a.unmatchedSpendFen);
}

function fact(room, row) {
  const {roomId, startedAt, binding} = room;
  const {status, observedAt, ordersAt, firstAt, through, spendFen, total, corrected,
    latestOrders, unmatchedSpendFen} = JSON.parse(row.payload);
  const base = {roomId, startedAt, binding, status, observedAt, evidenceAt: row.evidenceAt, corrected,
    ...(corrected && {revisedAt: row.evidenceAt})};
  if (status === 'PAUSE') return {...base, paired: null};
  if (row.company === 'orgalpha') return {...base, firstAt, through, spendFen, payments: total};
  return {...base, ordersAt, complete: true, sessionSpendFen: spendFen + unmatchedSpendFen, orderCount: latestOrders,
    paired: {firstAt, through, spendFen, orderCount: total, unmatchedSpendFen}};
}

export function createDecisionCapture(db, company) {
  if (!['orgbravo', 'orgalpha'].includes(company)) throw new TypeError('未知采集企业');
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_decision_capture (
    company TEXT NOT NULL, identity TEXT NOT NULL, seq INTEGER NOT NULL, evidenceAt INTEGER NOT NULL,
    payload TEXT NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(company,identity,seq)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS knowledge_decision_expiry ON knowledge_decision_capture(company,evidenceAt)`);
  const latest = db.prepare('SELECT * FROM knowledge_decision_capture WHERE company=? AND identity=? ORDER BY seq DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO knowledge_decision_capture VALUES(?,?,?,?,?,?)');
  const scan = db.prepare('SELECT * FROM knowledge_decision_capture WHERE company=? AND identity=? ORDER BY seq');
  const purge = db.prepare(`DELETE FROM knowledge_decision_capture WHERE (company,identity,seq) IN (
    SELECT company,identity,seq FROM knowledge_decision_capture c WHERE company=? AND evidenceAt<? AND
      (SELECT evidenceAt FROM knowledge_decision_capture tail WHERE tail.company=c.company AND tail.identity=c.identity
        ORDER BY seq DESC LIMIT 1)<? ORDER BY evidenceAt LIMIT 512)`);

  // 与原窗口计分分开保存。重复扫描不改变首次可见时间，订正仅追加到发现时刻。
  function observe(room, evidenceAt) {
    const key = identity(company, room);
    const point = key && sample(company, room, evidenceAt);
    if (!point) return;
    const last = latest.get(company, key);
    let corrected = !!room.corrected;
    if (last) {
      if (last.evidenceAt > evidenceAt || last.seal !== seal(last)) return;
      const prior = JSON.parse(last.payload);
      if (point.observedAt < prior.observedAt || point.ordersAt < prior.ordersAt) return;
      if (prior.status === 'PAUSE') {
        if (point.status === 'PAUSE') return point;
        if (point.firstAt <= prior.observedAt) return;
      } else if (point.status === 'LIVING') {
        corrected ||= regressed(prior, point);
        if (point.through === prior.through && (!corrected || prior.corrected)) return point;
      }
    }
    const seq = (last?.seq ?? 0) + 1;
    if (seq > capacity(room.startedAt, evidenceAt)) return point;
    const payload = JSON.stringify({...point, corrected});
    insert.run(company, key, seq, evidenceAt, payload, seal({company, identity: key, seq, evidenceAt, payload}));
    return point;
  }

  function read(room, at) {
    const key = identity(company, room);
    if (!key || room.status !== 'END' || room.mature !== true &&
        !(room.settled === true && room.corrected === true) || room.reportRegressed ||
        room.historyOnly && room.corrected && !(company === 'orgalpha' && room.settled && room.verifiedProcessArchive) ||
        !time(at) || !time(room.endedAt) || room.endedAt <= room.startedAt) return null;
    const until = Math.min(at, room.endedAt - 1, room.evidenceAt ?? at, room.availableAt ?? at);
    if (!time(until)) return null;
    const facts = [];
    for (const row of scan.iterate(company, key)) {
      if (row.seq !== facts.length + 1 || row.seq > capacity(room.startedAt, row.evidenceAt) ||
          row.evidenceAt < (facts.at(-1)?.evidenceAt ?? room.startedAt) || row.seal !== seal(row)) return null;
      if (row.evidenceAt > until) break;
      facts.push(fact(room, row));
    }
    return facts;
  }
  return {observe, read, identity: room => identity(company, room), expire: cutoff => purge.run(company, cutoff, cutoff).changes < 512};
}
