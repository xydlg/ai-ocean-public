import {openTenantLedger} from '../../../core/api/control-ledger.mjs';
export {bindEvidence} from '../../../core/api/control-ledger.mjs';

export function openControlLedger(path) {
  return openTenantLedger('orgalpha', path);
}
