export const nativeAdSamples = Symbol('nativeAdSamples');

export function rawSpendFen(row) {
  const raw = Object.hasOwn(row, 'rawFen') ? row.rawFen : row.fen;
  return Number.isSafeInteger(raw) && raw >= 0 && raw <= row.fen ? raw : null;
}

export function consistentRoomSpend(rows) {
  const first = rows[0] && rawSpendFen(rows[0]);
  return first != null && rows.every(row => row && rawSpendFen(row) === first);
}
