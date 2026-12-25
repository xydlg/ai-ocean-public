import {transaction} from '../runtime/transaction.mjs';

const maxInteger = Number.MAX_SAFE_INTEGER;
const validAmount = value => value === null || Number.isSafeInteger(value) && value > 0;
const failure = (status, message) => Object.assign(new Error(message), {status});

function requireAnchorId(anchorId) {
  if (typeof anchorId !== 'string' || !anchorId || !anchorId.isWellFormed() ||
      anchorId.trim() !== anchorId || /\p{Cc}/u.test(anchorId)) {
    throw failure(400, '主播 ID 无效');
  }
}

export function createAnchorGoals(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS anchor_goals (
    anchor_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND ${maxInteger}),
    target_cost_fen INTEGER CHECK(target_cost_fen BETWEEN 1 AND ${maxInteger}),
    spend_alert_fen INTEGER CHECK(spend_alert_fen BETWEEN 1 AND ${maxInteger})
  ) STRICT`);
  const select = db.prepare(`SELECT revision, target_cost_fen AS targetCostFen, spend_alert_fen AS spendAlertFen
    FROM anchor_goals WHERE anchor_id=?`);
  const write = db.prepare(`INSERT INTO anchor_goals (anchor_id, revision, target_cost_fen, spend_alert_fen)
    VALUES (?,?,?,?) ON CONFLICT(anchor_id) DO UPDATE SET revision=excluded.revision,
      target_cost_fen=excluded.target_cost_fen, spend_alert_fen=excluded.spend_alert_fen`);

  function read(anchorId) {
    const row = select.get(anchorId);
    return row ? {...row} : {revision: 0, targetCostFen: null, spendAlertFen: null};
  }

  return {
    get(anchorId) {
      requireAnchorId(anchorId);
      return read(anchorId);
    },
    save(anchorId, input) {
      requireAnchorId(anchorId);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure(400, '经营目标格式无效');
      const {revision, targetCostFen, spendAlertFen} = input;
      if (!Number.isSafeInteger(revision) || revision < 0) throw failure(400, '需要有效的经营目标版本');
      if (!validAmount(targetCostFen) || !validAmount(spendAlertFen)) {
        throw failure(400, '经营目标须为正整数分或空值');
      }
      return transaction(db, () => {
        const current = read(anchorId);
        const unchanged = current.targetCostFen === targetCostFen && current.spendAlertFen === spendAlertFen;
        // An immediate retry of an applied save can return its result without another write.
        if (unchanged && revision === current.revision - 1) return current;
        if (revision !== current.revision) throw failure(409, '经营目标已更新，请刷新后重试');
        if (unchanged) return current;
        if (revision === maxInteger) throw failure(409, '经营目标版本已达上限');
        const next = {revision: revision + 1, targetCostFen, spendAlertFen};
        // Keep the revision even if both amounts have been cleared.
        write.run(anchorId, next.revision, targetCostFen, spendAlertFen);
        return next;
      });
    },
  };
}
