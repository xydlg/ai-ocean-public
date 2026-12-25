import {createHash} from 'node:crypto';

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export function knowledgeRechecks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_rechecks (
    roomId TEXT PRIMARY KEY, seal TEXT NOT NULL, checkedAt INTEGER NOT NULL, payload TEXT NOT NULL,
    digest TEXT NOT NULL) STRICT, WITHOUT ROWID`);
  const get = db.prepare('SELECT * FROM td_knowledge_rechecks WHERE roomId=?');
  return function check(row, at) {
    const item = get.get(row.roomId);
    if (!item || item.seal !== row.seal) return;
    const {roomId, seal, checkedAt, payload} = item;
    if (checkedAt > at || checkedAt < Math.max(row.ordersAt, row.observedAt) ||
        digest([roomId, seal, checkedAt, payload]) !== item.digest) return false;
    const {stamp, orders, readings} = JSON.parse(payload);
    if (stamp !== row.stamp || !Array.isArray(orders) || orders.length !== 2 ||
        !orders.every((order, index) => order.from === row.startedAt && order.to === row.endedAt &&
          order.stamp === stamp && order.roomId === roomId && order.count === row.orderCount &&
          order.ordersAt > (index ? orders[0].ordersAt : row.ordersAt) && order.ordersAt <= checkedAt)) return false;
    const ids = JSON.parse(row.accountIds);
    if (!ids.length || readings.length !== ids.length || !readings.every(([id, first, last], index) =>
      id === ids[index] && first?.at > row.observedAt && first.at < last?.at && last.at <= checkedAt &&
      Number.isSafeInteger(first.fen) && first.fen >= 0 && first.fen === last.fen)) return false;
    if (readings.reduce((total, [, first]) => total + first.fen, 0) !== row.sessionSpendFen) return false;
    return checkedAt;
  };
}
