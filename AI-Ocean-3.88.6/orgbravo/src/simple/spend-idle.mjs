import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';

const idleMs = 10 * 60_000;
// The collector waits 60 s after a round completes. Allow scheduling jitter,
// but never bridge an entire missing poll (including on older Ubuntu collectors).
const maxPollWaitMs = 90_000;

export const spendIdleSchema = `
  CREATE TABLE IF NOT EXISTS anchor_api_activity (
    binding_id INTEGER NOT NULL REFERENCES anchor_bindings(seq), sampled_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL, stat_date TEXT, remote_binding TEXT, sequence INTEGER,
    standard INTEGER, marketing INTEGER, quiet_from INTEGER, quiet_to INTEGER,
    growth_from INTEGER, growth_after INTEGER, growth_at INTEGER, growth_edition TEXT,
    PRIMARY KEY(binding_id,sampled_at)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS anchor_quiet_runs ON anchor_api_activity(binding_id,quiet_from,quiet_to)
    WHERE quiet_to-quiet_from>=600000;
  CREATE INDEX IF NOT EXISTS anchor_growth ON anchor_api_activity(binding_id,growth_at)
    WHERE growth_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS anchor_api_gaps (
    binding_id INTEGER NOT NULL REFERENCES anchor_bindings(seq), at INTEGER NOT NULL, PRIMARY KEY(binding_id,at)
  ) STRICT, WITHOUT ROWID;`;

// These receipts are kept separately from the daily accounting points: an API
// failure breaks a quiet interval even when it returned no counters to record.
export function createSpendIdleMonitor(db) {
  const last = db.prepare('SELECT * FROM anchor_api_activity WHERE binding_id=? ORDER BY sampled_at DESC LIMIT 1');
  const insert = db.prepare(`INSERT INTO anchor_api_activity(binding_id,sampled_at,completed_at,stat_date,remote_binding,sequence,
    standard,marketing,quiet_from,quiet_to,growth_from,growth_after,growth_at,growth_edition) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const removeGap = db.prepare('DELETE FROM anchor_api_activity WHERE binding_id=? AND sampled_at=? AND stat_date IS NULL');
  const discardQuiet = db.prepare(`UPDATE anchor_api_activity SET quiet_from=NULL,quiet_to=NULL
    WHERE binding_id=? AND stat_date=? AND completed_at>=? AND quiet_from IS NOT NULL`);
  const discardGrowth = db.prepare(`UPDATE anchor_api_activity SET growth_at=NULL
    WHERE binding_id=? AND stat_date=? AND growth_at>=? AND (growth_edition=? OR growth_edition IS NULL)`);
  const interrupt = db.prepare('INSERT OR IGNORE INTO anchor_api_gaps VALUES(?,?)');
  const consumeGaps = db.prepare('DELETE FROM anchor_api_gaps WHERE binding_id=? AND at<=?');
  const pendingGap = db.prepare('SELECT 1 FROM anchor_api_gaps WHERE binding_id=? AND at<=? LIMIT 1');
  const runs = db.prepare(`SELECT quiet_from AS start,max(quiet_to) AS end FROM anchor_api_activity
    WHERE binding_id=? AND quiet_to-quiet_from>=600000 AND quiet_to>=? GROUP BY quiet_from ORDER BY quiet_from`);
  const growthAfter = db.prepare(`SELECT growth_from AS baseline,growth_at AS detected FROM anchor_api_activity
    WHERE binding_id IN (SELECT value FROM json_each(?)) AND growth_at>? AND growth_after>=?
    ORDER BY growth_at,growth_from LIMIT 1`);
  const baselineAt = db.prepare(`SELECT sampled_at FROM anchor_api_activity
    WHERE binding_id=? AND sampled_at BETWEEN ? AND ? AND quiet_to IS NOT NULL ORDER BY sampled_at DESC LIMIT 1`);
  const prune = db.prepare('DELETE FROM anchor_api_activity WHERE binding_id=? AND sampled_at<?');

  function record(binding, frame, daily, growth) {
    const previous = last.get(binding);
    if (previous && frame.sampledAt <= previous.sampled_at) {
      if (frame.sampledAt !== previous.sampled_at || previous.stat_date !== null) return false;
      // A first real reading can share the clock tick of a restart notification.
      removeGap.run(binding, frame.sampledAt);
    }
    const receipt = frame.collector;
    const remote = receipt ? JSON.stringify([receipt.storeId, receipt.bindingId, frame.captureContinuityId ?? null]) : null;
    const sequence = receipt?.sequence ?? null;
    const standard = daily.standard, marketing = daily.marketing;
    const interrupted = consumeGaps.run(binding, frame.completedAt).changes > 0;
    let since = null, through = null;
    if (standard && marketing) {
      since = Math.max(standard.at, marketing.at);
      through = Math.min(standard.at, marketing.at);
      if (!interrupted && previous?.quiet_from != null && previous.stat_date === frame.statDate &&
          previous.standard === standard.spend && previous.marketing === marketing.spend &&
          frame.sampledAt >= previous.completed_at && frame.sampledAt - previous.completed_at <= maxPollWaitMs &&
          since - previous.quiet_to <= evidenceLifetimeMs && remote === previous.remote_binding &&
          (sequence === null || sequence === previous.sequence + 1)) since = previous.quiet_from;
    }
    insert.run(binding, frame.sampledAt, frame.completedAt, frame.statDate, remote, sequence,
      standard?.spend ?? null, marketing?.spend ?? null, since, through,
      growth?.from ?? null, growth?.after ?? null, growth?.at ?? null, growth?.edition ?? null);
    return !!growth || (since !== null && through - since >= idleMs);
  }

  function pendingEnd(accounts, floor, date, now) {
    if (!accounts.length) return null;
    let from = floor, through = now;
    for (const {seq} of accounts) {
      const latest = last.get(seq);
      if (!latest || latest.stat_date !== date || latest.completed_at > now ||
          latest.quiet_from === null || latest.quiet_to === null ||
          now - latest.quiet_to > evidenceLifetimeMs || pendingGap.get(seq, now)) return null;
      from = Math.max(from, latest.quiet_from);
      through = Math.min(through, latest.quiet_to);
    }
    // Current status only uses each account's latest run. Older certified
    // plateaus still belong to the separate, growth-triggered split rule.
    return through - from >= idleMs ? {status: 'pending_end', from, through} : null;
  }

  // The bridge can replay a whole batch for A before delivering B's readings.
  // Intersect the certified plateaus in observation time, then find the first
  // already-recorded increase after the overlap, independent of delivery order.
  function split(accounts, floor) {
    const ids = accounts.map(a => a.seq);
    const periods = [];
    for (const id of ids) {
      const rows = runs.all(id, floor + idleMs);
      if (!rows.length) return null;
      periods.push(rows);
    }
    const cursors = ids.map(() => 0);
    for (;;) {
      const intervals = periods.map((rows, i) => rows[cursors[i]]);
      if (intervals.some(row => !row)) return null;
      const from = Math.max(floor, ...intervals.map(i => i.start));
      const to = Math.min(...intervals.map(i => i.end));
      if (to - from >= idleMs) {
        const growth = growthAfter.get(JSON.stringify(ids), from + idleMs, from + idleMs);
        if (!growth) return null;
        // Keep the start near the resumed spend, even after a long break in
        // sampling. Neighbouring accounts can have staggered opening baselines.
        const limit = growth.baseline;
        if (limit >= from) {
          const lower = Math.max(from, limit - evidenceLifetimeMs);
          const baselines = ids.map(id => baselineAt.get(id, lower, limit)?.sampled_at ?? limit);
          return {end: from, start: Math.min(...baselines), detected: growth.detected};
        }
      }
      intervals.forEach((row, i) => { if (row.end === to) cursors[i]++; });
    }
  }

  return {record, pendingEnd, split, gap: (id, at) => interrupt.run(id, at),
    invalidate(id, date, at, edition) {
      discardQuiet.run(id, date, at);
      discardGrowth.run(id, date, at, edition);
    },
    pruneBefore: (accounts, at) => { for (const {seq} of accounts) prune.run(seq, at); }};
}
