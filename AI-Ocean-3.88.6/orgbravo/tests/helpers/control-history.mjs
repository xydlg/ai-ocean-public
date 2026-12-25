import {receiptKey} from '../../src/orgbravo/receipt-state.mjs';

export function archivedReceipt(row, {observedAt}) {
  return {...receiptKey(row), version: 2, state: 'verified', createdAt: row.sentAt,
    sentAt: row.sentAt, updatedAt: observedAt, rejectionConfirmed: false, attribution: 'official',
    platform: {accepted: true, officialRequestId: 'local-sqlite-' + row.requestId}};
}
